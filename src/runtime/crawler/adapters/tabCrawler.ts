// Visible in-tab crawler. Crawls *in the Spidyy Chrome tab*: loads each resource in the tab,
// lets the spider overlay walk the live page touching every link it discovers (boxed by its real
// frontier status), highlights the passages it extracts, then follows the best next link in the
// same tab. All discovery goes through the shared frontier/graph, so the app's crawl map, the
// evidence list and the agent see exactly what the tab crawler found.
import type { GraphNode } from '../../../shared/types';
import type { BrowserOperator } from '../../computer/browser/browserOperator';
import type { CrawlEngine } from '../engine';
import type { TaskGraph } from '../graph';
import { canonicalUrl, classifyUrl, domainOf, tokenize } from '../relevance';
import { parseHtml } from './document';
import { robotsAllows } from './web';

export interface TabCrawlOptions {
  /** Max links the spider visibly touches per page (all links are still discovered). */
  maxTouches?: number;
  /** Max relevant text blocks highlighted per page. */
  maxExtracts?: number;
  /** Animation pacing multiplier (0 = no waiting, used by tests). */
  pace?: number;
}

export interface TabCrawlHooks {
  checkpoint: () => Promise<void>;
  activity: (kind: 'action' | 'discovery' | 'extraction' | 'warning', title: string, detail?: string, data?: Record<string, unknown>) => void;
}

type Geometry = Awaited<ReturnType<BrowserOperator['geometry']>>;

export class TabCrawler {
  pagesCrawled = 0;
  active = false;
  private pace: number;

  constructor(
    private browser: BrowserOperator,
    private engine: CrawlEngine,
    private graph: TaskGraph,
    private hooks: TabCrawlHooks,
  ) {
    this.pace = process.env.SPIDYY_FAST_ANIM === '1' ? 0 : 1;
  }

  private wait(ms: number) {
    const t = ms * this.pace;
    return t > 0 ? new Promise((r) => setTimeout(r, t)) : Promise.resolve();
  }

  private counts() {
    const st = this.engine.frontier.stats();
    return { queued: st.byStatus.queued, explored: st.byStatus.explored };
  }

  /**
   * Crawls the page currently open in the tab: indexes it, then the spider walks it top→bottom,
   * touching discovered links and highlighting extracted passages. Must be called under browser.lock.
   */
  async crawlCurrentPage(node: GraphNode | null, opts: TabCrawlOptions = {}): Promise<{ node: GraphNode | null; geometry: Geometry | null }> {
    const pace = opts.pace ?? 1;
    const url = await this.browser.currentUrl();
    if (!url || !/^https?:/.test(url)) return { node, geometry: null };
    this.active = true;
    try {
      // Make sure the page we are on is a frontier node (it may have been reached by a click).
      if (!node) {
        node = this.engine.frontier.discover({ location: url, kind: 'webpage', label: url, parentId: null, depth: 0, source: 'tab', priority: 0.9, reason: 'opened in the Spidyy tab' }).node;
      }
      if (!node) return { node, geometry: null };
      await this.browser.ensureSpider();
      const geo = await this.browser.geometry();
      if (geo.captcha) {
        this.engine.frontier.markBlocked(node.id, 'human verification (CAPTCHA) shown — not bypassed');
        await this.browser.spider('hud', { state: 'blocked by a human check', note: 'Spidyy does not bypass CAPTCHAs' });
        this.hooks.activity('warning', 'Human-verification page — skipped', url, { nodeId: node.id });
        return { node, geometry: geo };
      }
      // 1) Index the live DOM (works for JS-rendered and logged-in pages).
      const html = await this.browser.html();
      const parsed = parseHtml(html, url);
      this.engine.addBytes(html.length);
      const { passages, created } = this.engine.ingest({ ...node, status: 'exploring' }, { ...parsed, html, finalUrl: url, bytes: html.length, rendered: true, format: 'html' }, 'tab');
      this.pagesCrawled++;
      const host = domainOf(url);
      this.hooks.activity('discovery', `Crawling in tab: ${parsed.title || url}`, `${parsed.links.length} links on page · ${created} new · ${passages.length} relevant passages`, { nodeId: node.id, url });

      // 2) Decide what the spider visibly touches: every relevant link + an even sample of the rest.
      const kw = new Set(this.engine.frontier.getKeywords());
      const self = canonicalUrl(url);
      const items = geo.links.filter((l) => canonicalUrl(l.href) !== self).map((l) => {
        const loc = canonicalUrl(l.href);
        const id = loc ? this.graph.nodeIdFor(classifyUrl(loc) === 'document' ? 'document' : 'webpage', loc) : null;
        const n = id ? this.graph.getNode(id) : null;
        return { ...l, node: n };
      });
      const kindOf = (n: GraphNode | null) =>
        !n ? 'skip' : n.status === 'blocked' ? 'blocked' : n.status === 'skipped' ? 'skip' : (n.status === 'queued' || n.status === 'explored' || n.status === 'exploring') && n.score >= 0.55 ? 'relevant' : 'found';
      const maxTouches = opts.maxTouches ?? 34;
      const relevant = items.filter((i) => kindOf(i.node) === 'relevant');
      const rest = items.filter((i) => kindOf(i.node) !== 'relevant');
      const step = Math.max(1, Math.floor(rest.length / Math.max(1, maxTouches - Math.min(relevant.length, maxTouches * 0.6))));
      const touches = [...relevant.slice(0, Math.ceil(maxTouches * 0.6)), ...rest.filter((_, i) => i % step === 0)].slice(0, maxTouches);
      const extracts = geo.blocks
        .map((b) => ({ ...b, hits: tokenize(b.text).filter((t) => kw.has(t)).length }))
        .filter((b) => b.hits >= 2 || passages.some((p) => b.text.includes(p.text.slice(0, 50))))
        .sort((a, b) => b.hits - a.hits)
        .slice(0, opts.maxExtracts ?? 6);
      // Links the legs can reach from a touch point: everything within ~reach px, boxed in passing.
      const shown = new Set(touches);
      const nearbyOf = (t: (typeof items)[number]) => {
        const out: { x: number; y: number; w: number; h: number; kind: string; label: string }[] = [];
        for (const o of items) {
          if (out.length >= 7 || shown.has(o)) continue;
          if (Math.abs(o.y - t.y) < 110 && Math.abs(o.x + o.w / 2 - (t.x + t.w / 2)) < 320) {
            shown.add(o);
            out.push({ x: o.x, y: o.y, w: o.w, h: o.h, kind: kindOf(o.node), label: o.text });
          }
        }
        return out;
      };
      type Step = { y: number; run: () => Promise<void> };
      const steps: Step[] = [
        ...touches.map((t) => ({
          y: t.y,
          run: async () => {
            const kind = kindOf(t.node);
            await this.browser.spider('visit', { x: t.x, y: t.y, w: t.w, h: t.h, label: t.text, url: t.href, kind, score: t.node?.score ?? 0, nearby: nearbyOf(t) });
            await this.wait((kind === 'relevant' ? 300 : kind === 'found' ? 120 : 70) * pace);
          },
        })),
        ...extracts.map((b) => ({
          y: b.y,
          run: async () => {
            const words = tokenize(b.text).filter((t) => kw.has(t));
            await this.browser.spider('extract', { x: b.x, y: b.y, w: b.w, h: Math.min(b.h, 160), label: [...new Set(words)].slice(0, 4).join(' · ') });
            await this.wait(420 * pace);
          },
        })),
      ].sort((a, b) => a.y - b.y);

      // 3) Walk the page top → bottom, scrolling with the spider.
      let n = 0;
      for (const s of steps) {
        await this.hooks.checkpoint();
        if (await this.browser.scrollIntoView(s.y, geo.vh)) await this.wait(320 * pace);
        await s.run();
        if (++n % 6 === 0) {
          const c = this.counts();
          await this.browser.spider('hud', { state: 'crawling ' + host, page: this.pagesCrawled, found: geo.links.length, queued: c.queued, extracted: extracts.length });
        }
      }
      const c = this.counts();
      await this.browser.spider('hud', { state: 'page indexed', page: this.pagesCrawled, found: geo.links.length, queued: c.queued, extracted: extracts.length, note: parsed.title || url });
      if (extracts.length) this.hooks.activity('extraction', `Extracted ${passages.length} passages from ${parsed.title || host}`, passages[0]?.text.slice(0, 200), { nodeId: node.id });
      return { node: this.graph.getNode(node.id), geometry: geo };
    } finally {
      this.active = false;
    }
  }

  /**
   * Uses a website's own search box in the tab: opens the site, the spider walks to the search
   * field, types the query visibly, submits, then crawls the results page in place so the result
   * links enter the frontier. Must be called under browser.lock.
   */
  async searchOnSite(siteUrl: string, query: string): Promise<boolean> {
    await this.browser.navigate(siteUrl);
    await this.browser.ensureSpider();
    const box = await this.browser.findSearchBox();
    if (!box) {
      this.hooks.activity('warning', `No search box found on ${domainOf(siteUrl)}`, 'Falling back to a web search.');
      return false;
    }
    await this.browser.spider('hud', { state: 'searching ' + domainOf(siteUrl), note: '“' + query + '”' });
    await this.browser.spider('visit', { ...box, label: query, url: siteUrl, kind: 'follow', score: 1 });
    await this.wait(900);
    this.hooks.activity('action', `Typing “${query}” into the ${domainOf(siteUrl)} search box`, box.label);
    await this.browser.submitSearch(query);
    const results = await this.crawlCurrentPage(null, { maxTouches: 40 });
    if (results.node) this.graph.patch(results.node.id, { label: `🔎 ${query} — ${domainOf(siteUrl)}`, reason: 'site search results', score: 1 });
    return true;
  }

  /** Opens a frontier resource in the tab — visibly following the link if it is on the current page. */
  async open(next: GraphNode, geo: Geometry | null): Promise<boolean> {
    const url = next.location!;
    if (!(await robotsAllows(url))) {
      this.engine.frontier.markBlocked(next.id, 'disallowed by robots.txt');
      return false;
    }
    const onPage = geo?.links.find((l) => canonicalUrl(l.href) === url);
    if (onPage) {
      if (await this.browser.scrollIntoView(onPage.y, geo!.vh)) await this.wait(450);
      await this.browser.spider('visit', { x: onPage.x, y: onPage.y, w: onPage.w, h: onPage.h, label: next.label, url, kind: 'follow', score: 1 });
      await this.browser.spider('hud', { state: 'following link', note: next.label });
      await this.wait(700);
    } else {
      await this.browser.spider('hud', { state: 'jumping to ' + domainOf(url), note: next.reason || next.label });
      await this.wait(500);
    }
    this.hooks.activity('action', `Tab → ${next.label.slice(0, 90)}`, `${url} · ${next.reason || ''}`, { nodeId: next.id });
    try {
      const r = await this.browser.navigate(url);
      if (r.status && r.status >= 400) {
        this.engine.frontier.markFailed(next.id, `HTTP ${r.status}`, r.status >= 500 || r.status === 429);
        return false;
      }
      return true;
    } catch (e) {
      this.engine.frontier.markFailed(next.id, (e as Error).message.split('\n')[0], true);
      return false;
    }
  }

  /**
   * Main visible crawl loop: claim the best frontier resource → open it in the tab → crawl it in
   * place → repeat. Documents (PDF etc.) are parsed by the background reader instead.
   */
  async run(opts: { maxPages: number; shouldStop: () => boolean; pace?: number }): Promise<number> {
    let pages = 0;
    let geo: Geometry | null = null;
    let idle = 0;
    while (pages < opts.maxPages && !opts.shouldStop()) {
      await this.hooks.checkpoint();
      const next = this.engine.claimNext();
      if (!next) {
        if (++idle > 12) break; // ~6s with nothing to do
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      idle = 0;
      if (classifyUrl(next.location!) === 'document') {
        await this.browser.spider('hud', { state: 'reading document', note: next.label });
        await this.engine.explore(next);
        continue;
      }
      const ok = await this.browser.lock.run(async () => {
        if (!(await this.open(next, geo))) return false;
        const res = await this.crawlCurrentPage(next, { pace: opts.pace });
        geo = res.geometry;
        return true;
      });
      if (ok) pages++;
    }
    return pages;
  }
}
