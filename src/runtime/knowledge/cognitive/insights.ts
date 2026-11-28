// Evidence-first insight generation. Observed facts are computed deterministically from stored
// observations (each with the observation ids that prove it). An optional model may add
// interpretation, hypotheses and recommendations, but every hypothesis/recommendation must cite
// fact indexes — uncited claims are dropped — and none of it is ever stored as a fact.
import { z } from 'zod';
import type { ModelProvider } from '../../intelligence/providers/provider';
import type { EntityRepo } from '../repo/entities';
import type { InsightRepo, Fact, Insight, InsightInput } from '../repo/insights';
import type { ObservationRepo, Observation } from '../repo/observations';
import type { OpsRepo } from '../repo/ops';
import type { Analyst, Period } from './analysis';
import { callStructured } from './structured';

export const NARRATIVE_PROMPT_VERSION = 'narrative-v1';
const narrativeSchema = z.object({
  interpretation: z.string().max(1200),
  hypotheses: z.array(z.object({ text: z.string().max(400), factIndexes: z.array(z.number().int().min(0)).min(1) })).max(5),
  recommendations: z.array(z.object({ text: z.string().max(400), factIndexes: z.array(z.number().int().min(0)).min(1) })).max(5),
  limitations: z.array(z.string().max(300)).max(5),
});

const fmtDate = (s: string) => s.slice(0, 10);
const money = (v: number | null, unit: string | null) => (v === null ? '?' : `${unit === 'INR' || !unit ? '₹' : unit + ' '}${v}`);

interface Draft {
  kind: string;
  title: string;
  scope: Record<string, unknown>;
  facts: Fact[];
  evidence: Observation[];
  interpretation: string;
  hypotheses: string[];
  recommendations: string[];
  limitations: string[];
  comparisonPeriod: InsightInput['comparisonPeriod'];
  consistency: number;
  contradicting: string[];
}

export class InsightEngine {
  constructor(
    private obs: ObservationRepo,
    private entities: EntityRepo,
    private insights: InsightRepo,
    private analyst: Analyst,
    private ops: OpsRepo,
    private provider: ModelProvider | null = null,
  ) {}

  /** Price movement for one product/brand across a period (optionally vs. a previous period). */
  async pricing(workspaceId: string, entityId: string, current: Period, previous?: Period): Promise<Insight> {
    const entity = this.entities.get(workspaceId, entityId);
    const tl = this.obs.list(workspaceId, { entityId, attribute: 'price', from: previous?.from ?? current.from, to: current.to });
    const cur = tl.filter((o) => o.observedAt >= current.from);
    if (cur.length < 1) throw new Error(`no price observations for ${entity.name} in the period`);
    const first = tl[0], last = tl[tl.length - 1];
    const facts: Fact[] = [
      { text: `${tl.length} price observation(s) for ${entity.name} between ${fmtDate(first.observedAt)} and ${fmtDate(last.observedAt)}.`, observationIds: tl.map((o) => o.id) },
      { text: `Price moved from ${money(first.valueNumeric, first.unit)} on ${fmtDate(first.observedAt)} to ${money(last.valueNumeric, last.unit)} on ${fmtDate(last.observedAt)}.`, observationIds: [first.id, last.id] },
    ];
    const events = this.obs.events(workspaceId, { entityId, from: previous?.from ?? current.from, to: current.to, types: ['price_decrease', 'price_increase'] });
    for (const e of events) facts.push({ text: `${fmtDate(e.occurredAt)}: ${e.summary}.`, observationIds: [e.observationId] });
    const decreases = events.filter((e) => e.eventType === 'price_decrease').length;
    const increases = events.filter((e) => e.eventType === 'price_increase').length;
    const changePct = first.valueNumeric && last.valueNumeric ? ((last.valueNumeric - first.valueNumeric) / first.valueNumeric) * 100 : 0;
    const contradictions = this.obs.contradictions(workspaceId, entityId).filter((c) => c.attribute === 'price');
    const draft: Draft = {
      kind: 'pricing_trend',
      title: `${entity.name}: price ${changePct < 0 ? 'down' : changePct > 0 ? 'up' : 'flat'} ${Math.abs(changePct).toFixed(1)}% (${fmtDate(first.observedAt)} → ${fmtDate(last.observedAt)})`,
      scope: { entityId, entityName: entity.name, attribute: 'price' },
      facts,
      evidence: tl,
      interpretation: decreases >= 2 && !increases
        ? `Repeated price cuts (${decreases} consecutive decreases) suggest a deliberate pricing move rather than a one-off promotion.`
        : decreases && increases ? 'Prices moved both down and up in this period, which is consistent with time-limited promotions.'
        : changePct ? `A single ${changePct < 0 ? 'reduction' : 'increase'} was observed.` : 'No price change was observed.',
      hypotheses: decreases >= 2 ? ['The competitor may be responding to a rival price cut or clearing inventory.', 'The lower price may be permanent repositioning — confirm with later observations.'] : [],
      recommendations: decreases ? ['Compare your own price for the closest equivalent product against the latest observed price.', 'Keep monitoring this product weekly to see whether the lower price holds.'] : [],
      limitations: [
        ...(tl.length < 4 ? [`Only ${tl.length} observation(s); the trend may not be representative.`] : []),
        'Listed prices can differ by seller, pack size and city; the evidence reflects the captured pages only.',
        ...(contradictions.length ? [`${contradictions.length} conflicting price report(s) exist for this product (see contradicting evidence).`] : []),
      ],
      comparisonPeriod: previous ? { current, previous } : { current },
      consistency: contradictions.length ? 0.6 : 1,
      contradicting: contradictions.flatMap((c) => [c.observationA, c.observationB]),
    };
    return this.finalise(workspaceId, draft);
  }

  /** Growth of customer pain points between two periods (optionally within a category). */
  async painPoints(workspaceId: string, q: { current: Period; previous: Period; categoryId?: string; top?: number }): Promise<Insight> {
    const trends = this.analyst.painPointTrends(workspaceId, q).slice(0, q.top ?? 5);
    if (!trends.length) throw new Error('no customer pain points recorded in the current period');
    const evidence = this.obs.byIds(workspaceId, trends.flatMap((t) => [...t.observationIds, ...t.previousObservationIds]));
    const facts: Fact[] = trends.map((t) => ({
      text: `"${t.label}" was mentioned ${t.current} time(s) in ${fmtDate(q.current.from)}–${fmtDate(q.current.to)} vs ${t.previous} in the previous period${t.growthPct !== null ? ` (${t.growthPct > 0 ? '+' : ''}${t.growthPct}%)` : ''}.`,
      observationIds: [...t.observationIds, ...t.previousObservationIds],
    }));
    const top = trends[0];
    const cat = q.categoryId ? this.entities.get(workspaceId, q.categoryId).name : 'tracked brands';
    const rising = trends.filter((t) => t.current > t.previous);
    const draft: Draft = {
      kind: 'pain_point_trend',
      title: `Customer complaints in ${cat}: "${top.label}" ${top.current > top.previous ? 'rising' : 'most frequent'}`,
      scope: { categoryId: q.categoryId ?? null, painPoints: trends.map((t) => t.label) },
      facts,
      evidence,
      interpretation: rising.length ? `${rising.length} complaint theme(s) are mentioned more often than in the previous period, led by "${top.label}".` : `"${top.label}" is the most frequent complaint theme, without growth versus the previous period.`,
      hypotheses: rising.length ? [`A recent product, formulation or fulfilment change may be driving "${top.label}" complaints.`] : [],
      recommendations: rising.length ? [`Read the cited reviews for "${top.label}" and check whether your own products share the issue.`, 'Address the theme explicitly in product pages or creatives if your product avoids it.'] : [],
      limitations: ['Complaint labels are assigned automatically and may be imperfect until reviewed.', 'Mention counts depend on which pages were captured in each period.'],
      comparisonPeriod: { current: q.current, previous: q.previous },
      consistency: 1,
      contradicting: [],
    };
    return this.finalise(workspaceId, draft);
  }

  /** New products and launches observed in a period. */
  async launches(workspaceId: string, current: Period): Promise<Insight> {
    const events = this.obs.events(workspaceId, { from: current.from, to: current.to, types: ['new_product', 'product_launch'] });
    if (!events.length) throw new Error('no product launches observed in the period');
    const evidence = this.obs.byIds(workspaceId, events.map((e) => e.observationId));
    const byEntity = new Map(evidence.map((o) => [o.id, this.entities.get(workspaceId, o.entityId).name]));
    const facts: Fact[] = events.map((e) => ({ text: `${fmtDate(e.occurredAt)}: ${byEntity.get(e.observationId) ?? ''} — ${e.summary}.`, observationIds: [e.observationId] }));
    return this.finalise(workspaceId, {
      kind: 'launch_activity', title: `${events.length} new product(s) observed ${fmtDate(current.from)}–${fmtDate(current.to)}`, scope: {}, facts, evidence,
      interpretation: 'These products appeared on captured pages for the first time in this period; "first seen" is not necessarily the launch date.',
      hypotheses: [], recommendations: ['Review the new listings for pricing and positioning against your range.'],
      limitations: ['First-seen dates depend on crawl frequency.'], comparisonPeriod: { current }, consistency: 1, contradicting: [],
    });
  }

  private async finalise(workspaceId: string, d: Draft): Promise<Insight> {
    const conf = this.analyst.confidence(workspaceId, d.evidence, d.consistency);
    let generator = 'analytics@1';
    let promptVersion: string | null = null;
    let interpretation = d.interpretation, hypotheses = d.hypotheses, recommendations = d.recommendations, limitations = d.limitations;
    if (this.provider) {
      try {
        const { data, usage } = await callStructured(this.provider, {
          system: 'You are a market analyst. Given numbered OBSERVED FACTS (which are the only things known to be true), write a short interpretation, hypotheses that need investigation and practical recommendations for an Indian D2C brand. Every hypothesis and recommendation must cite the fact numbers it relies on. Do not introduce new facts, numbers or claims not supported by the facts.',
          user: `Insight: ${d.title}\n\nOBSERVED FACTS:\n${d.facts.map((f, i) => `[${i}] ${f.text}`).join('\n')}\n\nKnown limitations:\n${d.limitations.map((l) => '- ' + l).join('\n')}`,
          schema: narrativeSchema,
          description: 'Submit interpretation, hypotheses, recommendations and limitations.',
        });
        const valid = (x: { factIndexes: number[] }) => x.factIndexes.every((i) => i >= 0 && i < d.facts.length);
        interpretation = data.interpretation;
        hypotheses = data.hypotheses.filter(valid).map((h) => `${h.text} [facts ${h.factIndexes.join(', ')}]`);
        recommendations = data.recommendations.filter(valid).map((r) => `${r.text} [facts ${r.factIndexes.join(', ')}]`);
        limitations = [...new Set([...d.limitations, ...data.limitations])];
        generator = `llm:${this.provider.model}`;
        promptVersion = NARRATIVE_PROMPT_VERSION;
        this.ops.recordUsage(workspaceId, { purpose: 'insight_narrative', provider: this.provider.id, model: this.provider.model, promptVersion, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, costUsd: usage.costUsd, latencyMs: usage.latencyMs });
      } catch (e) {
        limitations = [...limitations, `Model narrative unavailable (${(e as Error).message.slice(0, 120)}); rule-based interpretation shown.`];
      }
    }
    return this.insights.create(workspaceId, {
      kind: d.kind, title: d.title, scope: d.scope, observedFacts: d.facts, interpretation, hypotheses, recommendations, limitations,
      confidenceScore: conf.score, confidenceBreakdown: { ...conf.breakdown }, comparisonPeriod: d.comparisonPeriod, generator, promptVersion,
      contradictingObservationIds: d.contradicting,
    });
  }
}
