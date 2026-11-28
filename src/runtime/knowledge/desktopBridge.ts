// Desktop-app access to the Market Knowledge Base. The local app always acts on the local
// workspace; arguments are validated per action. (External tools use the REST API instead.)
import { z } from 'zod';
import type { KnowledgeService } from './service';
import { LOCAL_WORKSPACE_ID as WS } from './service';
import { weekPeriods } from './cognitive/reports';

const iso = z.string().refine((s) => Number.isFinite(Date.parse(s))).transform((s) => new Date(s).toISOString());

export async function handleKnowledgeCommand(kb: KnowledgeService, action: string, args: Record<string, unknown>, info: { apiPort: number | null }): Promise<unknown> {
  switch (action) {
    case 'overview': {
      const q = kb.ops.quality(WS);
      return { quality: q, brands: kb.entities.list(WS, { type: 'brand' }).length, products: kb.entities.list(WS, { type: 'product' }).length, sources: kb.sources.list(WS).length, health: kb.health() };
    }
    case 'search':
      return kb.observations.search(WS, z.object({ q: z.string().min(1).max(200) }).parse(args).q, 30);
    case 'entities': {
      const a = z.object({ type: z.enum(['brand', 'product', 'category', 'topic']).optional(), q: z.string().max(200).optional() }).parse(args);
      return kb.entities.list(WS, a).map((e) => ({ ...e, observations: kb.observations.list(WS, { entityId: e.id, limit: 10000 }).length }));
    }
    case 'history': {
      const a = z.object({ entityId: z.string(), attribute: z.string().default('price') }).parse(args);
      return { entity: kb.entities.get(WS, a.entityId), attribute: a.attribute, timeline: kb.observations.timeline(WS, a.entityId, a.attribute), events: kb.observations.events(WS, { entityId: a.entityId }) };
    }
    case 'observations': {
      const a = z.object({ entityId: z.string() }).parse(args);
      return kb.observations.list(WS, { entityId: a.entityId, includeRejected: true }).reverse().slice(0, 300);
    }
    case 'evidence':
      return kb.observations.evidence(WS, z.object({ observationId: z.string() }).parse(args).observationId);
    case 'insights':
      return kb.insightsRepo.list(WS, { limit: 50 });
    case 'insight': {
      const ins = kb.insightsRepo.get(WS, z.object({ id: z.string() }).parse(args).id);
      return { ...ins, evidenceDetail: kb.observations.byIds(WS, ins.evidence.map((e) => e.observationId)) };
    }
    case 'generateInsight': {
      const period = z.object({ from: iso, to: iso });
      const a = z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('pricing'), entityId: z.string(), current: period.optional() }),
        z.object({ kind: z.literal('pain_points'), current: period.optional(), previous: period.optional() }),
      ]).parse(args);
      const wk = weekPeriods();
      if (a.kind === 'pricing') return kb.insights.pricing(WS, a.entityId, a.current ?? { from: '2000-01-01T00:00:00.000Z', to: new Date().toISOString() });
      return kb.insights.painPoints(WS, { current: a.current ?? wk.current, previous: a.previous ?? wk.previous });
    }
    case 'feedback': {
      const a = z.object({ targetType: z.enum(['observation', 'insight']), targetId: z.string(), verdict: z.enum(['correct', 'incorrect', 'uncertain']), correction: z.record(z.string(), z.unknown()).nullable().optional(), note: z.string().max(2000).optional() }).parse(args);
      return kb.submitFeedback(WS, { ...a, reviewer: 'local-user' });
    }
    case 'weekly':
      return kb.reports.weekly(WS, new Date());
    case 'painPoints':
      return kb.observations.painPoints(WS);
    case 'apiInfo':
      return { port: info.apiPort, baseUrl: info.apiPort ? `http://127.0.0.1:${info.apiPort}/v1` : null, health: kb.health() };
    default:
      throw new Error(`unknown knowledge action ${action}`);
  }
}
