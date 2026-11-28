// Deterministic analytics over market memory: confidence scoring, period comparison, trends,
// contradiction detection and opportunity heatmaps. These produce the *facts* insights rest on.
import type { DatabaseSync } from 'node:sqlite';
import type { Observation } from '../repo/observations';
import { ObservationRepo } from '../repo/observations';
import type { Row } from '../repo/common';

export interface Period {
  from: string;
  to: string;
}
export interface ConfidenceBreakdown {
  evidenceCount: number;
  sourceCount: number;
  avgSourceReliability: number;
  avgExtractionConfidence: number;
  consistency: number;
  validatedShare: number;
}

const hostOf = (o: Observation) => {
  try {
    return o.sourceId || (o.sourceUrl ? new URL(o.sourceUrl).host : 'unknown');
  } catch {
    return 'unknown';
  }
};

export class Analyst {
  constructor(private db: DatabaseSync, private obs: ObservationRepo) {}

  sourceReliability(workspaceId: string, ids: string[]): Map<string, number> {
    const m = new Map<string, number>();
    if (!ids.length) return m;
    const rows = this.db.prepare(`SELECT id, reliability FROM sources WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(workspaceId, ...ids) as Row[];
    for (const r of rows) m.set(r.id as string, Number(r.reliability));
    return m;
  }

  /** Confidence in [0,1] from evidence volume, source diversity & reliability, extraction confidence and agreement. */
  confidence(workspaceId: string, evidence: Observation[], consistency = 1): { score: number; breakdown: ConfidenceBreakdown } {
    const n = evidence.length;
    const srcIds = [...new Set(evidence.map((o) => o.sourceId).filter(Boolean) as string[])];
    const rel = this.sourceReliability(workspaceId, srcIds);
    const sources = new Set(evidence.map(hostOf));
    const avgRel = n ? evidence.reduce((s, o) => s + (o.sourceId ? rel.get(o.sourceId) ?? 0.5 : 0.5), 0) / n : 0;
    const avgConf = n ? evidence.reduce((s, o) => s + o.confidenceScore, 0) / n : 0;
    const validated = n ? evidence.filter((o) => o.validationStatus === 'validated').length / n : 0;
    const score = Math.min(1, 0.25 * Math.min(1, n / 5) + 0.2 * Math.min(1, sources.size / 3) + 0.2 * avgRel + 0.2 * avgConf + 0.15 * consistency + 0.05 * validated);
    const r3 = (x: number) => Number(x.toFixed(3));
    return { score: r3(score), breakdown: { evidenceCount: n, sourceCount: sources.size, avgSourceReliability: r3(avgRel), avgExtractionConfidence: r3(avgConf), consistency: r3(consistency), validatedShare: r3(validated) } };
  }

  stats(list: Observation[]) {
    const nums = list.map((o) => o.valueNumeric).filter((v): v is number => v !== null);
    return {
      count: list.length,
      observationIds: list.map((o) => o.id),
      numeric: nums.length ? { min: Math.min(...nums), max: Math.max(...nums), avg: Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)), first: nums[0], last: nums[nums.length - 1] } : null,
    };
  }

  comparePeriods(workspaceId: string, q: { entityIds?: string[]; attribute?: string; eventType?: string; current: Period; previous: Period }) {
    const cur = this.obs.list(workspaceId, { entityIds: q.entityIds, attribute: q.attribute, eventType: q.eventType, from: q.current.from, to: q.current.to });
    const prev = this.obs.list(workspaceId, { entityIds: q.entityIds, attribute: q.attribute, eventType: q.eventType, from: q.previous.from, to: q.previous.to });
    const a = this.stats(cur), b = this.stats(prev);
    return {
      current: { period: q.current, ...a },
      previous: { period: q.previous, ...b },
      delta: {
        count: a.count - b.count,
        countPct: b.count ? Number((((a.count - b.count) / b.count) * 100).toFixed(1)) : null,
        avgPct: a.numeric && b.numeric && b.numeric.avg ? Number((((a.numeric.avg - b.numeric.avg) / b.numeric.avg) * 100).toFixed(2)) : null,
      },
    };
  }

  /**
   * Two observations of the same numeric attribute for the same entity, from different sources,
   * within `windowHours` of each other, that disagree by more than `tolerancePct`.
   */
  detectContradictions(workspaceId: string, opts: { entityId?: string; windowHours?: number; tolerancePct?: number } = {}) {
    const window = (opts.windowHours ?? 24) * 36e5;
    const tol = (opts.tolerancePct ?? 2) / 100;
    const list = this.obs.list(workspaceId, { entityId: opts.entityId }).filter((o) => o.valueNumeric !== null);
    const groups = new Map<string, Observation[]>();
    for (const o of list) groups.set(`${o.entityId}|${o.attribute}`, [...(groups.get(`${o.entityId}|${o.attribute}`) || []), o]);
    const found: { a: string; b: string; detail: string }[] = [];
    for (const g of groups.values()) {
      for (let i = 0; i < g.length; i++) for (let k = i + 1; k < g.length; k++) {
        const a = g[i], b = g[k];
        if (Math.abs(Date.parse(a.observedAt) - Date.parse(b.observedAt)) > window || hostOf(a) === hostOf(b)) continue;
        const diff = Math.abs(a.valueNumeric! - b.valueNumeric!) / Math.max(Math.abs(a.valueNumeric!), Math.abs(b.valueNumeric!));
        if (diff <= tol) continue;
        const detail = `${a.attribute}: ${a.valueNumeric} (${a.sourceUrl ?? hostOf(a)}) vs ${b.valueNumeric} (${b.sourceUrl ?? hostOf(b)}) within ${opts.windowHours ?? 24}h`;
        if (this.obs.addContradiction(workspaceId, a.entityId, a.attribute, a.id, b.id, detail)) found.push({ a: a.id, b: b.id, detail });
      }
    }
    return found;
  }

  painPointTrends(workspaceId: string, q: { current: Period; previous: Period; categoryId?: string }) {
    const cur = this.obs.painPoints(workspaceId, { ...q.current, categoryId: q.categoryId });
    const prev = new Map(this.obs.painPoints(workspaceId, { ...q.previous, categoryId: q.categoryId }).map((p) => [p.id, p]));
    return cur.filter((p) => p.mentions > 0).map((p) => {
      const before = prev.get(p.id)?.mentions ?? 0;
      return { painPointId: p.id, label: p.label, categoryId: p.categoryId, current: p.mentions, previous: before, growthPct: before ? Number((((p.mentions - before) / before) * 100).toFixed(1)) : null, observationIds: p.observationIds, previousObservationIds: prev.get(p.id)?.observationIds ?? [] };
    }).sort((a, b) => b.current - b.previous - (a.current - a.previous));
  }

  /**
   * Category × pain-point heatmap for niche discovery. Opportunity score rewards growing, frequent
   * complaints in categories with few tracked products (a rough proxy for an underserved need).
   */
  opportunityHeatmap(workspaceId: string, q: { current: Period; previous: Period }) {
    const trends = this.painPointTrends(workspaceId, q);
    const catName = new Map((this.db.prepare("SELECT id, name FROM market_entities WHERE workspace_id = ? AND entity_type = 'category'").all(workspaceId) as Row[]).map((r) => [r.id as string, r.name as string]));
    const productsPerCat = new Map((this.db.prepare('SELECT category_entity_id c, COUNT(*) n FROM products WHERE workspace_id = ? GROUP BY category_entity_id').all(workspaceId) as Row[]).map((r) => [(r.c as string) ?? '', Number(r.n)]));
    return trends.map((t) => {
      const growth = t.previous ? (t.current - t.previous) / t.previous : t.current > 0 ? 1 : 0;
      const supply = productsPerCat.get(t.categoryId ?? '') ?? 0;
      const score = Number((Math.log1p(t.current) * (1 + Math.max(0, growth)) / (1 + Math.log1p(supply))).toFixed(3));
      return { category: t.categoryId ? catName.get(t.categoryId) ?? t.categoryId : 'uncategorised', categoryId: t.categoryId, painPoint: t.label, mentions: t.current, previousMentions: t.previous, growthPct: t.growthPct, trackedProducts: supply, opportunityScore: score, observationIds: t.observationIds };
    }).sort((a, b) => b.opportunityScore - a.opportunityScore);
  }
}
