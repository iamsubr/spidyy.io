// Weekly market intelligence report and change alerts, assembled only from stored evidence.
import type { EntityRepo } from '../repo/entities';
import type { ObservationRepo } from '../repo/observations';
import type { Analyst, Period } from './analysis';
import type { InsightEngine } from './insights';
import type { Insight } from '../repo/insights';

const DAY = 86400000;
export const weekPeriods = (end = new Date()): { current: Period; previous: Period } => {
  const to = new Date(end.getTime());
  const from = new Date(to.getTime() - 7 * DAY);
  const pfrom = new Date(from.getTime() - 7 * DAY);
  return { current: { from: from.toISOString(), to: to.toISOString() }, previous: { from: pfrom.toISOString(), to: from.toISOString() } };
};

export class Reports {
  constructor(private obs: ObservationRepo, private entities: EntityRepo, private analyst: Analyst, private engine: InsightEngine) {}

  async weekly(workspaceId: string, end = new Date(), opts: { generateInsights?: boolean } = {}) {
    const { current, previous } = weekPeriods(end);
    const events = this.obs.events(workspaceId, { from: current.from, to: current.to });
    const name = (id: string) => {
      try {
        return this.entities.get(workspaceId, id).name;
      } catch {
        return id;
      }
    };
    const priceChanges = events.filter((e) => e.eventType === 'price_decrease' || e.eventType === 'price_increase').map((e) => ({ entity: name(e.entityId), entityId: e.entityId, summary: e.summary, magnitudePct: e.magnitude, at: e.occurredAt, observationId: e.observationId }));
    const newProducts = events.filter((e) => e.eventType === 'new_product' || e.eventType === 'product_launch').map((e) => ({ entity: name(e.entityId), summary: e.summary, at: e.occurredAt, observationId: e.observationId }));
    const discounts = events.filter((e) => e.eventType === 'discount_started').map((e) => ({ entity: name(e.entityId), summary: e.summary, at: e.occurredAt, observationId: e.observationId }));
    const painPoints = this.analyst.painPointTrends(workspaceId, { current, previous }).slice(0, 10);
    const ads = this.obs.list(workspaceId, { eventType: 'ad_creative', from: current.from, to: current.to });
    this.analyst.detectContradictions(workspaceId);
    const contradictions = this.obs.contradictions(workspaceId).filter((c) => !c.resolved).slice(0, 10);
    const insights: Insight[] = [];
    if (opts.generateInsights !== false) {
      for (const entityId of [...new Set(priceChanges.map((p) => p.entityId))].slice(0, 5)) insights.push(await this.engine.pricing(workspaceId, entityId, current, previous));
      if (painPoints.length) insights.push(await this.engine.painPoints(workspaceId, { current, previous }));
      if (newProducts.length) insights.push(await this.engine.launches(workspaceId, current));
    }
    const md = [
      `# Weekly market intelligence: ${current.from.slice(0, 10)} → ${current.to.slice(0, 10)}`,
      '',
      `## Pricing (${priceChanges.length} change${priceChanges.length === 1 ? '' : 's'})`,
      ...(priceChanges.length ? priceChanges.map((p) => `- **${p.entity}**: ${p.summary} (obs ${p.observationId})`) : ['- No price changes observed.']),
      '',
      `## New products (${newProducts.length})`,
      ...(newProducts.length ? newProducts.map((p) => `- **${p.entity}**: first seen ${p.at.slice(0, 10)} (obs ${p.observationId})`) : ['- None observed.']),
      '',
      `## Discounts (${discounts.length})`,
      ...(discounts.length ? discounts.map((d) => `- **${d.entity}**: ${d.summary}`) : ['- None observed.']),
      '',
      '## Customer pain points',
      ...(painPoints.length ? painPoints.map((p) => `- "${p.label}": ${p.current} this week vs ${p.previous} last week${p.growthPct !== null ? ` (${p.growthPct > 0 ? '+' : ''}${p.growthPct}%)` : ''}`) : ['- None recorded.']),
      '',
      `## Advertising: ${ads.length} ad creative(s) captured`,
      '',
      `## Conflicting evidence (${contradictions.length})`,
      ...(contradictions.length ? contradictions.map((c) => `- ${c.detail}`) : ['- None.']),
      '',
      '## Insights',
      ...(insights.length ? insights.map((i) => `- ${i.title} (confidence ${i.confidenceScore}) — insight ${i.id}`) : ['- Not enough evidence for insights this week.']),
      '',
      '_Every item above links to stored observations; interpretations are labelled separately inside each insight._',
    ].join('\n');
    return { period: { current, previous }, priceChanges, newProducts, discounts, painPoints, adCreatives: ads.length, contradictions, insightIds: insights.map((i) => i.id), markdown: md };
  }

  /** Market-change alerts since a time, using simple, explainable thresholds. */
  alerts(workspaceId: string, since: string, thresholds = { pricePct: 5, complaintSpike: 3 }) {
    const events = this.obs.events(workspaceId, { from: since });
    const out: { type: string; severity: 'info' | 'warning'; message: string; observationId?: string; at: string }[] = [];
    for (const e of events) {
      if ((e.eventType === 'price_decrease' || e.eventType === 'price_increase') && Math.abs(e.magnitude ?? 0) >= thresholds.pricePct) out.push({ type: e.eventType, severity: 'warning', message: e.summary, observationId: e.observationId, at: e.occurredAt });
      if (e.eventType === 'new_product' || e.eventType === 'product_launch') out.push({ type: e.eventType, severity: 'info', message: e.summary, observationId: e.observationId, at: e.occurredAt });
    }
    const now = new Date().toISOString();
    const trends = this.analyst.painPointTrends(workspaceId, { current: { from: since, to: now }, previous: { from: new Date(Date.parse(since) - (Date.now() - Date.parse(since))).toISOString(), to: since } });
    for (const t of trends) if (t.current >= thresholds.complaintSpike && t.current >= 2 * Math.max(1, t.previous)) out.push({ type: 'complaint_spike', severity: 'warning', message: `"${t.label}" complaints: ${t.current} vs ${t.previous} in the prior window`, at: now });
    return out;
  }
}
