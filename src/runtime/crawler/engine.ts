// Active Crawler engine: continuously explores the frontier in the background while the task
// orchestrator works. Bounded by the task's limits; pausable; every step is a real fetch whose
// results are published as graph events.
import fs from 'node:fs';
import path from 'node:path';
import type { CrawlLimits, GraphNode } from '../../shared/types';
import type { TaskGraph } from './graph';
import { CrawlFrontier, type Candidate } from './frontier';
import { fetchResource, WebFetchError } from './adapters/web';
import { classifyUrl, looksLikeInjection, rankPassages } from './relevance';
import type { BrowserOperator } from '../computer/browser/browserOperator';
import { sleep } from '../util/async';
import { logger } from '../util/log';

/** A page the crawler explored, handed to the market knowledge engine (if enabled). */
export interface CrawlCapture {
  url: string;
  html?: string;
  text: string;
  title?: string;
  via: 'web' | 'tab';
  nodeId: string;
}

export interface CrawlEngineDeps {
  onCapture?: (c: CrawlCapture) => void;
  graph: TaskGraph;
  limits: CrawlLimits;
  allowedDomains: string[];
  browser: BrowserOperator;
  cacheDir: string;
}

export class CrawlEngine {
  readonly frontier: CrawlFrontier;
  private running = false;
  private paused = false;
  private abort = new AbortController();
  private startedAt = 0;
  private bytes = 0;
  private active = 0;
  private workers: Promise<void>[] = [];
  private lastDiscoveryNote = 0;
  stopReason: string | null = null;

  constructor(private deps: CrawlEngineDeps) {
    this.frontier = new CrawlFrontier(deps.graph, deps.limits, deps.allowedDomains);
    fs.mkdirSync(deps.cacheDir, { recursive: true });
  }

  get isRunning(): boolean {
    return this.running;
  }
  get activeCount(): number {
    return this.active;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopReason = null;
    this.startedAt = this.startedAt || Date.now();
    this.abort = new AbortController();
    this.workers = Array.from({ length: this.deps.limits.concurrency }, (_, i) => this.worker(i));
  }

  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }

  async stop(reason = 'stopped'): Promise<void> {
    this.stopReason = reason;
    this.running = false;
    this.abort.abort();
    await Promise.allSettled(this.workers);
  }

  seed(c: Candidate): GraphNode | null {
    return this.frontier.discover(c).node;
  }

  /** Is there useful exploration left (queued work or in-flight fetches)? */
  busy(): boolean {
    return this.active > 0 || (this.frontier.hasQueued() && !this.frontier.budgetExhausted());
  }

  private limitsReached(): string | null {
    if (!this.startedAt) this.startedAt = Date.now();
    const minutes = (Date.now() - this.startedAt) / 60000;
    if (minutes > this.deps.limits.maxMinutes) return `time budget (${this.deps.limits.maxMinutes} min) reached`;
    if (this.bytes > this.deps.limits.maxDownloadMB * 1024 * 1024) return `download budget (${this.deps.limits.maxDownloadMB} MB) reached`;
    if (this.frontier.budgetExhausted()) return `resource budget (${this.deps.limits.maxResources}) reached`;
    return null;
  }

  private async worker(i: number): Promise<void> {
    while (this.running) {
      if (this.paused) {
        await sleep(300, this.abort.signal).catch(() => undefined);
        continue;
      }
      const limit = this.limitsReached();
      if (limit) {
        if (!this.stopReason) {
          this.stopReason = limit;
          this.deps.graph.activity('warning', `Crawler budget: ${limit}`);
        }
        await sleep(1000, this.abort.signal).catch(() => undefined);
        continue;
      }
      const node = this.frontier.next();
      if (!node) {
        await sleep(400, this.abort.signal).catch(() => undefined);
        continue;
      }
      this.active++;
      try {
        await this.explore(node);
      } catch (e) {
        logger.warn('explore failed', { worker: i, url: node.location, error: String(e) });
      } finally {
        this.active--;
      }
    }
  }

  cachePath(nodeId: string): string {
    return path.join(this.deps.cacheDir, nodeId + '.txt');
  }

  readCached(nodeId: string): string | null {
    try {
      return fs.readFileSync(this.cachePath(nodeId), 'utf8');
    } catch {
      return null;
    }
  }

  /** Explore one web resource: fetch → extract → record evidence → discover links. */
  async explore(node: GraphNode): Promise<void> {
    const g = this.deps.graph;
    const url = node.location!;
    try {
      const res = await fetchResource(url, {
        maxBytes: Math.min(15, this.deps.limits.maxDownloadMB) * 1024 * 1024,
        render: (u) => this.deps.browser.renderHeadless(u),
        signal: this.abort.signal,
      });
      this.bytes += res.bytes;
      this.ingest(node, res, 'web');
    } catch (e) {
      if (this.abort.signal.aborted) {
        g.patch(node.id, { status: 'queued' });
        return;
      }
      if (e instanceof WebFetchError) {
        if (e.blocked) this.frontier.markBlocked(node.id, e.message);
        else this.frontier.markFailed(node.id, e.message, e.retryable);
      } else {
        this.frontier.markFailed(node.id, (e as Error).message, false);
      }
    }
  }

  /** Records an explored resource: cache text, evidence passages, discovered links → frontier.
   *  Shared by background fetchers and the visible in-tab crawler. */
  ingest(
    node: GraphNode,
    res: { title?: string; description?: string; text: string; headings: string[]; links: { href: string; text: string }[]; finalUrl: string; bytes: number; rendered: boolean; format: string; html?: string },
    via: 'web' | 'tab',
  ): { passages: { text: string; score: number }[]; created: number; relevance: number } {
    const g = this.deps.graph;
    const url = node.location!;
    try {
      this.deps.onCapture?.({ url: res.finalUrl || url, html: res.html, text: res.text, title: res.title, via, nodeId: node.id });
    } catch {
      /* capture is best-effort and must never break crawling */
    }
    const injection = looksLikeInjection(res.text);
    fs.writeFileSync(this.cachePath(node.id), `${res.title || ''}\n${res.description || ''}\n\n${res.text}`);
    const passages = rankPassages(res.text, this.frontier.getKeywords(), 4);
    const relevance = passages.length ? Math.min(1, passages[0].score) : 0;
    this.frontier.markExplored(node.id, {
      label: (res.title || node.label).slice(0, 200),
      score: Math.max(node.score, Number((0.5 * node.score + 0.5 * relevance).toFixed(3))),
      meta: {
        description: res.description, headings: res.headings.slice(0, 15), bytes: res.bytes, chars: res.text.length,
        rendered: res.rendered, finalUrl: res.finalUrl, links: res.links.length, injectionSuspected: injection || undefined,
        format: res.format, via,
      },
    });
    if (injection) g.activity('warning', 'Untrusted instructions detected in page content', `${url} contains text addressed to AI agents. It is treated as data only.`, { nodeId: node.id });
    for (const p of passages) g.addEvidence(node.id, 'passage', p.text, url, p.score);
    let created = 0;
    const seen = new Set<string>();
    for (const link of res.links.slice(0, via === 'tab' ? 400 : 150)) {
      if (seen.has(link.href)) continue;
      seen.add(link.href);
      const cls = classifyUrl(link.href);
      const { created: isNew } = this.frontier.discover({
        location: link.href, kind: cls === 'document' ? 'document' : 'webpage', label: link.text || link.href, anchorText: link.text,
        parentId: node.id, depth: node.depth + 1, source: via, edgeKind: cls === 'document' ? 'references' : 'links_to',
      });
      if (isNew) created++;
    }
    if (via === 'web' && (Date.now() - this.lastDiscoveryNote > 1500 || relevance > 0.6)) {
      this.lastDiscoveryNote = Date.now();
      g.activity('discovery', `Explored ${res.title || url}`, `${created} new connected resources · ${passages.length} relevant passages${res.rendered ? ' · rendered JS' : ''} · background`, { nodeId: node.id, url });
    }
    return { passages, created, relevance };
  }

  /** Claims the next frontier resource for the visible tab (same rules as background workers). */
  claimNext(): GraphNode | null {
    this.startedAt ||= Date.now();
    if (this.limitsReached()) return null;
    return this.frontier.next();
  }

  addBytes(n: number) {
    this.bytes += n;
  }
}
