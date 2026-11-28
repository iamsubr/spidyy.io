// REST API for the Market Knowledge & Learning Engine (versioned under /v1).
// Auth: `Authorization: Bearer spk_…` workspace API keys with roles; workspace creation uses the
// SPIDYY_ADMIN_TOKEN bootstrap token. Every handler is workspace-scoped by the authenticated key.
import http from 'node:http';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import type { KnowledgeService } from '../service';
import type { Principal, Role } from '../repo/workspaces';
import { ConflictError, ForbiddenError, NotFoundError } from '../repo/common';
import { RuleExtractor } from '../cognitive/ruleExtractor';
import { weekPeriods } from '../cognitive/reports';
import { logger } from '../../util/log';
import { newId } from '../../util/ids';

type Handler = (ctx: { p: Principal; params: Record<string, string>; query: URLSearchParams; body: unknown }) => Promise<unknown> | unknown;
interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  roles: Role[] | 'admin-token' | 'public';
  handler: Handler; // for admin-token/public routes `p` is not set
  raw?: boolean; // handler returns { contentType, body }
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const READ: Role[] = ['admin', 'analyst', 'reviewer'];
const ANALYSE: Role[] = ['admin', 'analyst'];
const INGEST: Role[] = ['admin', 'analyst', 'ingest'];
const REVIEW: Role[] = ['admin', 'analyst', 'reviewer'];
const ADMIN: Role[] = ['admin'];

const iso = z.string().refine((s) => Number.isFinite(Date.parse(s)), 'must be an ISO date').transform((s) => new Date(s).toISOString());
const period = z.object({ from: iso, to: iso });
const itemSchema = z.object({ kind: z.enum(['review', 'comment', 'ad', 'listing', 'post']), text: z.string().max(5000), author: z.string().max(200).optional(), rating: z.number().min(0).max(5).optional(), date: z.string().max(40).optional(), url: z.string().url().optional(), price: z.number().positive().optional(), product: z.string().max(200).optional(), brand: z.string().max(200).optional() });
const sourceKind = z.enum(['website', 'competitor_site', 'product_page', 'ecommerce', 'reviews', 'social', 'youtube', 'ad_library', 'news', 'integration', 'other']);
const hintsSchema = z.object({ brand: z.string().max(200).optional(), product: z.string().max(200).optional(), category: z.string().max(120).optional() }).optional();
const captureSchema = z.object({
  url: z.string().url().refine((u) => /^https?:/.test(u), 'http(s) only'),
  html: z.string().max(10_000_000).optional(),
  text: z.string().max(2_000_000).optional(),
  title: z.string().max(500).optional(),
  capturedAt: iso.optional(),
  publishedAt: iso.optional(),
  sourceKind: sourceKind.optional(),
  sourceName: z.string().max(200).optional(),
  idempotencyKey: z.string().max(200).optional(),
  hints: hintsSchema,
  items: z.array(itemSchema).max(2000).optional(),
  process: z.enum(['async', 'sync']).default('async'),
  extractor: z.enum(['rule', 'llm']).default('rule'),
}).refine((c) => c.html || c.text || c.items?.length, 'html, text or items is required');

export function buildRoutes(svc: KnowledgeService): Route[] {
  const routes: Route[] = [];
  const add = (method: string, path: string, roles: Route['roles'], handler: Handler, raw = false) => {
    const keys: string[] = [];
    const pattern = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, pattern, keys, roles, handler, raw });
  };
  const ws = (p: Principal) => p.workspaceId;
  const audit = (p: Principal, action: string, target?: string, detail?: unknown) => svc.ops.audit(p.workspaceId, `key:${p.keyId}`, action, target, detail);

  // ---------------- system ----------------
  add('GET', '/v1/health', 'public', () => svc.health());
  add('POST', '/v1/workspaces', 'admin-token', ({ body }) => {
    const b = z.object({ name: z.string().min(1).max(120), retentionDays: z.number().int().min(1).max(3650).nullable().optional() }).parse(body);
    const w = svc.workspaces.create(b.name, { retentionDays: b.retentionDays ?? null });
    const key = svc.workspaces.createApiKey(w.id, 'admin', 'initial admin key');
    svc.ops.audit(w.id, 'admin-token', 'workspace.create', w.id);
    return { workspace: w, apiKey: { id: key.id, secret: key.secret, role: 'admin', note: 'Shown once. Store it securely.' } };
  });
  add('GET', '/v1/workspace', READ, ({ p }) => svc.workspaces.get(ws(p)));
  add('PATCH', '/v1/workspace', ADMIN, ({ p, body }) => {
    const b = z.object({ name: z.string().min(1).max(120).optional(), retentionDays: z.number().int().min(1).max(3650).nullable().optional(), trainingExportAllowed: z.boolean().optional() }).parse(body);
    audit(p, 'workspace.update', ws(p), b);
    return svc.workspaces.update(ws(p), b);
  });
  add('DELETE', '/v1/workspace', ADMIN, async ({ p, query }) => {
    if (query.get('confirm') !== ws(p)) throw new HttpError(400, 'Pass ?confirm=<workspace id> to permanently delete this workspace and all its data.');
    await svc.deleteWorkspace(ws(p));
    return { deleted: ws(p) };
  });
  add('POST', '/v1/workspace/retention', ADMIN, async ({ p }) => svc.applyRetention(ws(p)));
  add('POST', '/v1/api-keys', ADMIN, ({ p, body }) => {
    const b = z.object({ role: z.enum(['admin', 'analyst', 'reviewer', 'ingest']), label: z.string().min(1).max(100) }).parse(body);
    const k = svc.workspaces.createApiKey(ws(p), b.role, b.label);
    audit(p, 'api_key.create', k.id, { role: b.role });
    return { id: k.id, secret: k.secret, role: b.role, note: 'Shown once.' };
  });
  add('DELETE', '/v1/api-keys/:id', ADMIN, ({ p, params }) => (svc.workspaces.revokeApiKey(ws(p), params.id), audit(p, 'api_key.revoke', params.id), { revoked: params.id }));
  add('GET', '/v1/audit', ADMIN, ({ p, query }) => svc.ops.auditLog(ws(p), Number(query.get('limit') || 200)));
  add('GET', '/v1/metrics/quality', READ, ({ p }) => svc.ops.quality(ws(p)));

  // ---------------- sources & ingestion ----------------
  add('POST', '/v1/sources', ANALYSE, ({ p, body }) => {
    const b = z.object({ kind: sourceKind, name: z.string().max(200).optional(), baseUrl: z.string().url(), reliability: z.number().min(0).max(1).optional(), termsNote: z.string().max(2000).optional() }).parse(body);
    const s = svc.sources.upsert(ws(p), b);
    audit(p, 'source.upsert', s.id);
    return s;
  });
  add('GET', '/v1/sources', READ, ({ p }) => svc.sources.list(ws(p)));
  add('GET', '/v1/sources/:id/freshness', READ, ({ p, params }) => svc.sources.freshness(ws(p), params.id));
  add('GET', '/v1/crawl-runs', READ, ({ p, query }) => svc.sources.listRuns(ws(p), { sourceId: query.get('sourceId') || undefined, limit: Number(query.get('limit') || 100) }));
  add('POST', '/v1/ingest', INGEST, async ({ p, body }) => {
    const b = captureSchema.parse(body);
    const { process: mode, extractor, ...capture } = b;
    const r = await svc.pipeline.ingest(ws(p), { ...capture, method: 'api_push' }, { processNow: mode === 'sync', extractor });
    return r;
  });
  add('GET', '/v1/artifacts', READ, ({ p, query }) => svc.sources.listArtifacts(ws(p), Number(query.get('limit') || 100)));
  add('GET', '/v1/artifacts/:id', READ, ({ p, params }) => ({ artifact: svc.sources.getArtifact(ws(p), params.id), processingRuns: svc.ops.runsForArtifact(ws(p), params.id) }));
  add('GET', '/v1/artifacts/:id/content', READ, async ({ p, params }) => {
    const a = svc.sources.getArtifact(ws(p), params.id);
    return { contentType: 'application/json', body: await svc.store.get(a.storageKey) };
  }, true);
  add('GET', '/v1/artifacts/:id/url', READ, async ({ p, params }) => {
    if (svc.store.kind !== 's3') throw new HttpError(400, 'Signed URLs are available with the S3 artifact store; use /content locally.');
    return { url: await svc.store.signedUrl(svc.sources.getArtifact(ws(p), params.id).storageKey, 900), expiresInSeconds: 900 };
  });
  add('POST', '/v1/artifacts/:id/reprocess', ANALYSE, async ({ p, params, body }) => {
    const b = z.object({ extractor: z.enum(['rule', 'llm']).default('rule') }).parse(body ?? {});
    const r = await svc.pipeline.process(ws(p), params.id, b.extractor);
    audit(p, 'artifact.reprocess', params.id, { extractor: b.extractor });
    return r;
  });

  // ---------------- market knowledge ----------------
  add('POST', '/v1/entities', ANALYSE, ({ p, body }) => {
    const b = z.object({ type: z.enum(['brand', 'product', 'category', 'topic']), name: z.string().min(1).max(200), parentId: z.string().max(64).optional(), aliases: z.array(z.string().max(200)).max(50).optional(), attributes: z.record(z.string(), z.unknown()).optional() }).parse(body);
    if (b.parentId) svc.entities.get(ws(p), b.parentId);
    return svc.entities.resolve(ws(p), b);
  });
  add('GET', '/v1/entities', READ, ({ p, query }) => svc.entities.list(ws(p), { type: (query.get('type') as 'brand') || undefined, q: query.get('q') || undefined, parentId: query.get('parentId') || undefined }));
  add('GET', '/v1/entities/:id', READ, ({ p, params }) => svc.entities.get(ws(p), params.id));
  add('GET', '/v1/entities/:id/history', READ, ({ p, params, query }) => {
    const attribute = query.get('attribute') || 'price';
    return { entity: svc.entities.get(ws(p), params.id), attribute, timeline: svc.observations.timeline(ws(p), params.id, attribute, query.get('from') || undefined, query.get('to') || undefined) };
  });
  add('GET', '/v1/entities/:id/changes', READ, ({ p, params, query }) => svc.observations.events(ws(p), { entityId: params.id, from: query.get('from') || undefined, to: query.get('to') || undefined }));
  add('POST', '/v1/observations', ANALYSE, ({ p, body }) => {
    const b = z.object({ entityId: z.string(), eventType: z.string().min(1).max(40), attribute: z.string().min(1).max(60), value: z.union([z.string().max(2000), z.number(), z.boolean()]), unit: z.string().max(20).optional(), quote: z.string().max(1000).optional(), sourceUrl: z.string().url().optional(), observedAt: iso, confidence: z.number().min(0).max(1).default(0.8) }).parse(body);
    svc.entities.get(ws(p), b.entityId);
    const r = svc.observations.record(ws(p), { ...b, extractionVersion: `manual:${p.keyId}` });
    audit(p, 'observation.record', r.observation.id);
    return r;
  });
  add('GET', '/v1/observations', READ, ({ p, query }) => svc.observations.list(ws(p), { entityId: query.get('entityId') || undefined, attribute: query.get('attribute') || undefined, eventType: query.get('eventType') || undefined, from: query.get('from') || undefined, to: query.get('to') || undefined, limit: Number(query.get('limit') || 500) }));
  add('GET', '/v1/observations/:id/evidence', READ, ({ p, params }) => svc.observations.evidence(ws(p), params.id));
  add('GET', '/v1/search', READ, ({ p, query }) => svc.observations.search(ws(p), z.string().min(1).max(200).parse(query.get('q') ?? ''), Number(query.get('limit') || 25)));
  add('GET', '/v1/pain-points', READ, ({ p, query }) => svc.observations.painPoints(ws(p), { categoryId: query.get('categoryId') || undefined, from: query.get('from') || undefined, to: query.get('to') || undefined }));

  // ---------------- cognitive engine ----------------
  add('POST', '/v1/extract', ANALYSE, async ({ body }) => {
    const b = z.object({ url: z.string().url(), html: z.string().max(5_000_000).optional(), text: z.string().max(1_000_000).optional(), items: z.array(itemSchema).max(500).optional(), hints: hintsSchema, extractor: z.enum(['rule', 'llm']).default('rule') }).parse(body);
    const ex = svc.pipeline.getExtractor(b.extractor);
    return ex.extract({ url: b.url, title: null, html: b.html ?? null, text: b.text ?? '', capturedAt: new Date().toISOString(), publishedAt: null, hints: b.hints ?? {}, items: b.items ?? [] });
  });
  add('POST', '/v1/analyze/compare', ANALYSE, ({ p, body }) => {
    const b = z.object({ entityIds: z.array(z.string()).max(100).optional(), attribute: z.string().optional(), eventType: z.string().optional(), current: period, previous: period }).parse(body);
    return svc.analyst.comparePeriods(ws(p), b);
  });
  add('POST', '/v1/insights/generate', ANALYSE, async ({ p, body }) => {
    const b = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('pricing'), entityId: z.string(), current: period, previous: period.optional() }),
      z.object({ kind: z.literal('pain_points'), categoryId: z.string().optional(), current: period, previous: period }),
      z.object({ kind: z.literal('launches'), current: period }),
    ]).parse(body);
    try {
      const ins = b.kind === 'pricing' ? await svc.insights.pricing(ws(p), b.entityId, b.current, b.previous)
        : b.kind === 'pain_points' ? await svc.insights.painPoints(ws(p), b)
        : await svc.insights.launches(ws(p), b.current);
      audit(p, 'insight.generate', ins.id, { kind: b.kind });
      return ins;
    } catch (e) {
      if (e instanceof NotFoundError) throw e;
      throw new HttpError(422, (e as Error).message); // not enough evidence — never invent an insight
    }
  });
  add('GET', '/v1/insights', READ, ({ p, query }) => svc.insightsRepo.list(ws(p), { kind: query.get('kind') || undefined }));
  add('GET', '/v1/insights/:id', READ, ({ p, params }) => {
    const ins = svc.insightsRepo.get(ws(p), params.id);
    return { ...ins, evidenceDetail: svc.observations.byIds(ws(p), ins.evidence.map((e) => e.observationId)).map((o) => ({ id: o.id, observedAt: o.observedAt, value: o.newValue, quote: o.quote, sourceUrl: o.sourceUrl, confidence: o.confidenceScore, validationStatus: o.validationStatus })) };
  });
  add('POST', '/v1/insights/:id/confidence', ANALYSE, ({ p, params }) => {
    const ins = svc.insightsRepo.get(ws(p), params.id);
    return svc.analyst.confidence(ws(p), svc.observations.byIds(ws(p), ins.evidence.filter((e) => e.role !== 'context').map((e) => e.observationId)), ins.evidence.some((e) => e.role === 'contradict') ? 0.6 : 1);
  });
  add('POST', '/v1/contradictions/detect', ANALYSE, ({ p, body }) => svc.analyst.detectContradictions(ws(p), z.object({ entityId: z.string().optional(), windowHours: z.number().min(1).max(720).optional(), tolerancePct: z.number().min(0).max(100).optional() }).parse(body ?? {})));
  add('GET', '/v1/contradictions', READ, ({ p, query }) => svc.observations.contradictions(ws(p), query.get('entityId') || undefined));
  add('GET', '/v1/reports/weekly', READ, async ({ p, query }) => svc.reports.weekly(ws(p), query.get('end') ? new Date(query.get('end')!) : new Date(), { generateInsights: query.get('insights') !== 'false' }));
  add('GET', '/v1/opportunities/heatmap', READ, ({ p, query }) => svc.analyst.opportunityHeatmap(ws(p), weekPeriods(query.get('end') ? new Date(query.get('end')!) : new Date())));
  add('GET', '/v1/alerts', READ, ({ p, query }) => svc.reports.alerts(ws(p), query.get('since') || new Date(Date.now() - 7 * 86400000).toISOString()));

  // ---------------- learning ----------------
  add('POST', '/v1/feedback', REVIEW, ({ p, body }) => {
    const b = z.object({ targetType: z.enum(['observation', 'insight', 'entity_match', 'pain_point', 'extraction']), targetId: z.string(), verdict: z.enum(['correct', 'incorrect', 'uncertain']), correction: z.record(z.string(), z.unknown()).nullable().optional(), note: z.string().max(2000).optional() }).parse(body);
    return svc.submitFeedback(ws(p), { ...b, reviewer: `key:${p.keyId}` });
  });
  add('GET', '/v1/feedback', READ, ({ p, query }) => svc.learning.listFeedback(ws(p), { targetType: query.get('targetType') || undefined, targetId: query.get('targetId') || undefined }));
  add('GET', '/v1/learning-examples', READ, ({ p, query }) => svc.learning.listExamples(ws(p), { task: query.get('task') || undefined, status: query.get('status') || undefined }));
  add('POST', '/v1/learning-examples/:id/validate', REVIEW, ({ p, params, body }) => {
    const b = z.object({ approve: z.boolean() }).parse(body);
    audit(p, 'learning_example.validate', params.id, b);
    return svc.learning.validateExample(ws(p), params.id, b.approve, `key:${p.keyId}`);
  });
  add('POST', '/v1/datasets', ANALYSE, async ({ p, body }) => {
    const b = z.object({ name: z.string().regex(/^[a-z0-9_-]{1,60}$/i), task: z.enum(['signal_classification', 'entity_resolution', 'pain_point_classification', 'insight_quality', 'extraction']), purpose: z.enum(['evaluation', 'training']).default('evaluation') }).parse(body);
    const ds = await svc.learning.createDataset(ws(p), { ...b, createdBy: `key:${p.keyId}`, trainingExportAllowed: svc.workspaces.get(ws(p)).trainingExportAllowed });
    audit(p, 'dataset.create', ds.id, { name: ds.name, version: ds.version, purpose: ds.purpose });
    return ds;
  });
  add('GET', '/v1/datasets', READ, ({ p }) => svc.learning.listDatasets(ws(p)));
  add('GET', '/v1/datasets/:id/export', ANALYSE, async ({ p, params }) => {
    const ds = svc.learning.getDataset(ws(p), params.id);
    if (ds.purpose === 'training' && !svc.workspaces.get(ws(p)).trainingExportAllowed) throw new ForbiddenError('Training export is not authorised for this workspace.');
    audit(p, 'dataset.export', ds.id);
    return { contentType: 'application/jsonl', body: await svc.learning.exportJsonl(ws(p), params.id), filename: `${ds.name}-v${ds.version}.jsonl` };
  }, true);
  add('POST', '/v1/evaluations', ANALYSE, async ({ p, body }) => {
    const b = z.object({ datasetId: z.string(), system: z.enum(['rule', 'llm']).default('rule') }).parse(body);
    const run = await svc.learning.evaluate(ws(p), b.datasetId, svc.systemUnderTest(b.system));
    audit(p, 'evaluation.run', run.id, { accuracy: run.accuracy });
    return run;
  });
  add('GET', '/v1/evaluations', READ, ({ p, query }) => svc.learning.evaluationRuns(ws(p), query.get('datasetId') || undefined));
  return routes;
}

/** Token bucket per API key. */
class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private perMinute: number) {}
  take(key: string): boolean {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: now };
    b.tokens = Math.min(this.perMinute, b.tokens + ((now - b.at) / 60000) * this.perMinute);
    b.at = now;
    if (b.tokens < 1) return (this.buckets.set(key, b), false);
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }
}

const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function startKnowledgeApi(svc: KnowledgeService, opts: { host: string; port: number; adminToken?: string; rateLimitPerMinute: number; maxBodyBytes?: number }) {
  const routes = buildRoutes(svc);
  const limiter = new RateLimiter(opts.rateLimitPerMinute);
  const maxBody = opts.maxBodyBytes ?? 20 * 1024 * 1024;
  const server = http.createServer(async (req, res) => {
    const reqId = newId('req');
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': reqId, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const method = req.method || 'GET';
      const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
      if (!route) return send(404, { error: 'not_found', message: `${method} ${url.pathname} is not a route`, requestId: reqId });
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(route!.pattern.exec(url.pathname)![i + 1])]));
      const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      let principal: Principal | null = null;
      if (route.roles === 'admin-token') {
        if (!opts.adminToken || !safeEq(auth, opts.adminToken)) return send(401, { error: 'unauthorized', message: 'Admin token required (SPIDYY_ADMIN_TOKEN).', requestId: reqId });
      } else if (route.roles !== 'public') {
        principal = svc.workspaces.authenticate(auth);
        if (!principal) return send(401, { error: 'unauthorized', message: 'Missing or invalid API key.', requestId: reqId });
        if (!route.roles.includes(principal.role)) return send(403, { error: 'forbidden', message: `Role "${principal.role}" cannot call this endpoint.`, requestId: reqId });
      }
      if (!limiter.take(principal?.keyId ?? req.socket.remoteAddress ?? 'anon')) return send(429, { error: 'rate_limited', message: 'Too many requests; slow down.', requestId: reqId }, { 'retry-after': '10' });
      let body: unknown = undefined;
      if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > maxBody) return send(413, { error: 'payload_too_large', message: `Body exceeds ${maxBody} bytes`, requestId: reqId });
          chunks.push(c as Buffer);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            return send(400, { error: 'invalid_json', message: 'Request body must be JSON', requestId: reqId });
          }
        }
      }
      const out = await route.handler({ p: principal!, params, query: url.searchParams, body });
      if (route.raw) {
        const r = out as { contentType: string; body: Buffer; filename?: string };
        res.writeHead(200, { 'content-type': r.contentType, 'x-request-id': reqId, 'cache-control': 'no-store', ...(r.filename ? { 'content-disposition': `attachment; filename="${r.filename}"` } : {}) });
        return res.end(r.body);
      }
      return send(method === 'POST' && route.roles === 'admin-token' ? 201 : 200, out);
    } catch (e) {
      if (e instanceof z.ZodError) return send(400, { error: 'validation_error', message: 'Invalid input', issues: e.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })), requestId: reqId });
      if (e instanceof HttpError) return send(e.status, { error: e.status === 422 ? 'insufficient_evidence' : 'bad_request', message: e.message, requestId: reqId });
      if (e instanceof NotFoundError) return send(404, { error: 'not_found', message: e.message, requestId: reqId });
      if (e instanceof ForbiddenError) return send(403, { error: 'forbidden', message: e.message, requestId: reqId });
      if (e instanceof ConflictError) return send(409, { error: 'conflict', message: e.message, requestId: reqId });
      if (/no approved examples|unknown extractor|unknown system|cannot evaluate|no AI model/.test((e as Error).message)) return send(422, { error: 'unprocessable', message: (e as Error).message, requestId: reqId });
      logger.error('knowledge api error', { reqId, error: String(e), stack: (e as Error).stack });
      return send(500, { error: 'internal_error', message: 'Internal error', requestId: reqId });
    }
  });
  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  return { server, port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export const ApiRoles = { READ, ANALYSE, INGEST, REVIEW, ADMIN };
export { RuleExtractor };
