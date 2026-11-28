// Persistent crawl frontier. Every discovered resource becomes a graph node with frontier fields
// (status, depth, score, parent, attempts, error). Deduplication is by canonical location.
import type { CrawlLimits, GraphNode, NodeKind, ResourceStatus } from '../../shared/types';
import type { TaskGraph } from './graph';
import { canonicalUrl, classifyUrl, domainAllowed, domainOf, scoreCandidate } from './relevance';

export interface Candidate {
  location: string; // URL or absolute path
  kind: NodeKind;
  label: string;
  parentId: string | null;
  depth: number;
  source: string; // which adapter / tool discovered it
  anchorText?: string;
  edgeKind?: 'links_to' | 'references' | 'contains' | 'discovered_from';
  /** Explicit priority override, e.g. from the AI planner or a search result rank. */
  priority?: number;
  reason?: string;
  meta?: Record<string, unknown>;
}

export interface FrontierStats {
  total: number;
  byStatus: Record<ResourceStatus, number>;
  domains: number;
}

export class CrawlFrontier {
  private keywords: string[] = [];
  private domainCounts = new Map<string, number>();
  private domainLastHit = new Map<string, number>();
  private exploredCount = 0;

  constructor(
    private graph: TaskGraph,
    private limits: CrawlLimits,
    private allowedDomains: string[],
  ) {
    // Rehydrate counts from persisted state (task resumed after restart).
    for (const n of graph.nodes()) {
      if (n.status === 'exploring') graph.patch(n.id, { status: 'queued' });
      if (n.location && (n.kind === 'webpage' || n.kind === 'document')) {
        if (n.status === 'explored') {
          this.exploredCount++;
          const d = domainOf(n.location);
          this.domainCounts.set(d, (this.domainCounts.get(d) || 0) + 1);
        }
      }
    }
  }

  setKeywords(k: string[]): void {
    this.keywords = [...new Set(k.map((x) => x.toLowerCase()))];
  }
  getKeywords(): string[] {
    return this.keywords;
  }
  setAllowedDomains(d: string[]): void {
    this.allowedDomains = d;
  }

  /** Adds a candidate. Returns the node (new or existing) and whether it was newly discovered. */
  discover(c: Candidate): { node: GraphNode | null; created: boolean } {
    const isWeb = /^https?:/i.test(c.location);
    const location = isWeb ? canonicalUrl(c.location) : c.location;
    if (!location) return { node: null, created: false };
    const id = this.graph.nodeIdFor(c.kind, location);
    const existing = this.graph.getNode(id);
    if (existing) {
      if (c.parentId) this.graph.link(c.parentId, id, c.edgeKind || 'links_to');
      // Higher explicit priority (e.g. AI request) can re-rank a queued node.
      if (c.priority !== undefined && existing.status === 'queued' && c.priority > existing.score) {
        this.graph.patch(id, { score: c.priority, reason: c.reason || existing.reason });
      }
      return { node: existing, created: false };
    }

    let status: ResourceStatus = 'queued';
    let reason = c.reason || '';
    let score = c.priority ?? 0.5;
    const parent = c.parentId ? this.graph.getNode(c.parentId) : null;

    if (isWeb) {
      const cls = classifyUrl(location);
      const s = scoreCandidate(this.keywords, {
        url: location,
        anchorText: c.anchorText || c.label,
        parentScore: parent?.score ?? 0.5,
        depth: c.depth,
        domainCount: this.domainCounts.get(domainOf(location)) || 0,
        sameDomainAsParent: parent?.location ? domainOf(parent.location) === domainOf(location) : false,
      });
      if (c.priority === undefined) {
        score = s.score;
        reason = reason || s.reason;
      }
      if (!domainAllowed(location, this.allowedDomains)) {
        status = 'blocked';
        reason = 'outside allowed domains';
      } else if (cls === 'asset' || cls === 'social') {
        status = 'skipped';
        reason = cls === 'asset' ? 'static asset' : 'social network page';
      } else if (cls === 'low_value' && c.priority === undefined) {
        status = 'skipped';
        reason = 'low information value (account/legal/navigation page)';
      } else if (c.depth > this.limits.maxDepth) {
        status = 'skipped';
        reason = `beyond max depth ${this.limits.maxDepth}`;
      } else if (c.priority === undefined && this.keywords.length && s.matched.length === 0 && c.depth > 1) {
        status = 'discovered'; // known but not worth queuing yet; can be promoted later
        reason = 'no relevance signal yet';
      }
    }

    const [node] = this.graph.ensure({
      id,
      kind: c.kind,
      label: (c.label || location).slice(0, 200),
      location,
      status,
      depth: c.depth,
      score,
      parentId: c.parentId,
      discoverySource: c.source,
      reason,
      meta: c.meta || {},
    });
    if (c.parentId) this.graph.link(c.parentId, id, c.edgeKind || 'links_to');
    return { node, created: true };
  }

  /** Picks the next resource to explore, respecting per-domain politeness and limits. */
  next(): GraphNode | null {
    if (this.exploredCount >= this.limits.maxResources) return null;
    const now = Date.now();
    const queued = this.graph
      .nodes()
      .filter((n) => n.status === 'queued' && n.location && /^https?:/.test(n.location))
      .sort((a, b) => b.score - a.score);
    for (const n of queued) {
      const d = domainOf(n.location!);
      if ((this.domainCounts.get(d) || 0) >= this.limits.perDomainLimit) {
        this.graph.patch(n.id, { status: 'skipped', reason: `per-domain limit (${this.limits.perDomainLimit}) reached` });
        continue;
      }
      const last = this.domainLastHit.get(d) || 0;
      if (now - last < 1000) continue; // 1 req/s per domain
      this.domainLastHit.set(d, now);
      this.domainCounts.set(d, (this.domainCounts.get(d) || 0) + 1);
      this.exploredCount++;
      return this.graph.patch(n.id, { status: 'exploring', attempts: n.attempts + 1 });
    }
    return null;
  }

  hasQueued(): boolean {
    return this.graph.nodes().some((n) => n.status === 'queued' && n.location && /^https?:/.test(n.location));
  }

  budgetExhausted(): boolean {
    return this.exploredCount >= this.limits.maxResources;
  }

  markExplored(id: string, changes: Partial<GraphNode> = {}): void {
    this.graph.patch(id, { ...changes, status: 'explored', error: null });
  }

  markFailed(id: string, error: string, retryable: boolean): void {
    const n = this.graph.getNode(id);
    if (!n) return;
    if (retryable && n.attempts <= this.limits.retryLimit) {
      this.exploredCount--;
      this.graph.patch(id, { status: 'queued', error, score: n.score * 0.8 });
    } else {
      this.graph.patch(id, { status: 'failed', error });
    }
  }

  markBlocked(id: string, reason: string): void {
    this.graph.patch(id, { status: 'blocked', reason });
  }

  /** AI-directed re-prioritisation: promote 'discovered' nodes matching new keywords, etc. */
  reprioritise(): number {
    let promoted = 0;
    for (const n of this.graph.nodes()) {
      if ((n.status !== 'discovered' && n.status !== 'queued') || !n.location || !/^https?:/.test(n.location)) continue;
      const parent = n.parentId ? this.graph.getNode(n.parentId) : null;
      const s = scoreCandidate(this.keywords, {
        url: n.location,
        anchorText: n.label,
        parentScore: parent?.score ?? 0.5,
        depth: n.depth,
        domainCount: this.domainCounts.get(domainOf(n.location)) || 0,
        sameDomainAsParent: parent?.location ? domainOf(parent.location) === domainOf(n.location) : false,
      });
      if (n.status === 'discovered' && s.matched.length > 0 && n.depth <= this.limits.maxDepth) {
        this.graph.patch(n.id, { status: 'queued', score: s.score, reason: `promoted: ${s.reason}` });
        promoted++;
      } else if (n.status === 'queued' && Math.abs(s.score - n.score) > 0.05 && n.discoverySource !== 'search' && n.discoverySource !== 'agent') {
        this.graph.patch(n.id, { score: s.score, reason: s.reason });
      }
    }
    return promoted;
  }

  stats(): FrontierStats {
    const byStatus: Record<ResourceStatus, number> = {
      discovered: 0, queued: 0, exploring: 0, explored: 0, skipped: 0, blocked: 0, failed: 0,
    };
    const domains = new Set<string>();
    let total = 0;
    for (const n of this.graph.nodes()) {
      if (!n.status || n.kind === 'action' || n.kind === 'finding') continue;
      total++;
      byStatus[n.status]++;
      if (n.location && /^https?:/.test(n.location)) domains.add(domainOf(n.location));
    }
    return { total, byStatus, domains: domains.size };
  }

  topQueued(n = 10): GraphNode[] {
    return this.graph
      .nodes()
      .filter((x) => x.status === 'queued')
      .sort((a, b) => b.score - a.score)
      .slice(0, n);
  }
}
