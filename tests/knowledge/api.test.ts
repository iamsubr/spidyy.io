// REST API, crawler integration and operational readiness (acceptance tests 4 & 10, Phase 5).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { makeService, productPage, SAMPLE_URL, tmp } from './fixtures';
import { startKnowledgeApi } from '../../src/runtime/knowledge/api/http';
import type { KnowledgeService } from '../../src/runtime/knowledge/service';
import { startRuntime } from '../../src/runtime/server';
import { CrawlEngine } from '../../src/runtime/crawler/engine';
import { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';
import { DEFAULT_LIMITS } from '../../src/shared/types';
import { setupGraph, startSite, waitFor } from '../helpers';

const ADMIN = 'test-admin-token-0123456789';

describe('REST API', () => {
  let svc: KnowledgeService;
  let base = '';
  let close: () => Promise<void>;
  const call = async (method: string, p: string, key?: string, body?: unknown) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') && !ct.includes('jsonl') ? await res.json() : await res.text() };
  };
  beforeAll(async () => {
    svc = makeService().svc;
    const api = await startKnowledgeApi(svc, { host: '127.0.0.1', port: 0, adminToken: ADMIN, rateLimitPerMinute: 1000 });
    base = `http://127.0.0.1:${api.port}`;
    close = api.close;
  });
  afterAll(async () => {
    await close();
    svc.close();
  });

  it('health is public; workspace creation needs the admin token', async () => {
    expect((await call('GET', '/v1/health')).body).toMatchObject({ status: 'ok', schema: { knowledge: 2, learning: 1 } });
    expect((await call('POST', '/v1/workspaces', 'wrong', { name: 'X' })).status).toBe(401);
    const r = await call('POST', '/v1/workspaces', ADMIN, { name: 'Acme' });
    expect(r.status).toBe(201);
    expect(r.body.apiKey.secret).toMatch(/^spk_/);
  });

  it('Test 4 — a key from one workspace cannot read or modify another workspace', async () => {
    const a = (await call('POST', '/v1/workspaces', ADMIN, { name: 'Brand A' })).body.apiKey.secret;
    const b = (await call('POST', '/v1/workspaces', ADMIN, { name: 'Brand B' })).body.apiKey.secret;
    const ing = await call('POST', '/v1/ingest', a, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 499 }), process: 'sync' });
    expect(ing.status).toBe(200);
    const artifactId = ing.body.artifact.id;
    const obs = (await call('GET', '/v1/observations', a)).body;
    expect(obs.length).toBeGreaterThan(0);
    const entityId = obs[0].entityId;
    for (const p of [`/v1/artifacts/${artifactId}`, `/v1/observations/${obs[0].id}/evidence`, `/v1/entities/${entityId}`, `/v1/entities/${entityId}/history`]) {
      expect((await call('GET', p, b)).status).toBe(404);
    }
    expect((await call('GET', '/v1/observations', b)).body).toEqual([]);
    expect((await call('GET', '/v1/search?q=serum', b)).body).toEqual([]);
    expect((await call('POST', '/v1/feedback', b, { targetType: 'observation', targetId: obs[0].id, verdict: 'incorrect' })).status).toBe(404);
    expect((await call('POST', `/v1/artifacts/${artifactId}/reprocess`, b, {})).status).toBe(404);
    expect((await call('POST', '/v1/insights/generate', b, { kind: 'pricing', entityId, current: { from: '2020-01-01', to: '2030-01-01' } })).status).toBe(404);
    // and A still sees its own data
    expect((await call('GET', `/v1/entities/${entityId}/history`, a)).body.timeline).toHaveLength(1);
  });

  it('roles are enforced, input is validated, and missing evidence is refused instead of invented', async () => {
    const admin = (await call('POST', '/v1/workspaces', ADMIN, { name: 'Roles' })).body.apiKey.secret;
    const reviewer = (await call('POST', '/v1/api-keys', admin, { role: 'reviewer', label: 'r' })).body.secret;
    const ingestOnly = (await call('POST', '/v1/api-keys', admin, { role: 'ingest', label: 'crawler' })).body.secret;
    expect((await call('GET', '/v1/observations', ingestOnly)).status).toBe(403);
    expect((await call('POST', '/v1/ingest', reviewer, { url: SAMPLE_URL, text: 'x' })).status).toBe(403);
    expect((await call('GET', '/v1/audit', reviewer)).status).toBe(403);
    expect((await call('POST', '/v1/ingest', ingestOnly, { url: 'ftp://x' })).status).toBe(400);
    expect((await call('POST', '/v1/ingest', ingestOnly, { url: SAMPLE_URL })).body.error).toBe('validation_error');
    const ent = (await call('POST', '/v1/entities', admin, { type: 'brand', name: 'EmptyBrand' })).body.entity;
    const none = await call('POST', '/v1/insights/generate', admin, { kind: 'pricing', entityId: ent.id, current: { from: '2020-01-01', to: '2030-01-01' } });
    expect(none.status).toBe(422);
    expect(none.body.error).toBe('insufficient_evidence');
    expect((await call('GET', '/v1/nope', admin)).status).toBe(404);
    const audit = (await call('GET', '/v1/audit', admin)).body;
    expect(audit.some((x: { action: string }) => x.action === 'api_key.create')).toBe(true);
  });

  it('end-to-end over HTTP: history, insight, feedback, dataset JSONL export and evaluation', async () => {
    const k = (await call('POST', '/v1/workspaces', ADMIN, { name: 'E2E' })).body.apiKey.secret;
    for (const [d, p] of [['2026-11-01', 499], ['2026-11-08', 479], ['2026-11-15', 449]] as const) {
      await call('POST', '/v1/ingest', k, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: p }), capturedAt: d, process: 'sync' });
    }
    await call('POST', '/v1/ingest', k, { url: 'https://reviews.example/r', hints: { product: 'Serum', brand: 'GlowLab' }, items: [{ kind: 'review', text: 'It burned and caused a rash' }, { kind: 'review', text: 'Never arrived, still not delivered' }], process: 'sync' });
    const product = (await call('GET', '/v1/entities?type=product', k)).body[0];
    const hist = (await call('GET', `/v1/entities/${product.id}/history?attribute=price`, k)).body;
    expect(hist.timeline.map((t: { value: number }) => t.value)).toEqual([499, 479, 449]);
    const ins = (await call('POST', '/v1/insights/generate', k, { kind: 'pricing', entityId: product.id, current: { from: '2026-11-01', to: '2026-11-30' } })).body;
    const got = (await call('GET', `/v1/insights/${ins.id}`, k)).body;
    expect(got.evidenceDetail).toHaveLength(3);
    expect(got.evidenceDetail[0].sourceUrl).toBe(SAMPLE_URL);
    const pains = (await call('GET', '/v1/observations?attribute=pain_point', k)).body;
    for (const p of pains) await call('POST', '/v1/feedback', k, { targetType: 'observation', targetId: p.id, verdict: 'correct' });
    const ex = (await call('GET', '/v1/learning-examples?status=candidate', k)).body;
    expect(ex).toHaveLength(2);
    for (const e of ex) await call('POST', `/v1/learning-examples/${e.id}/validate`, k, { approve: true });
    const ds = (await call('POST', '/v1/datasets', k, { name: 'pains', task: 'pain_point_classification' })).body;
    expect(ds).toMatchObject({ version: 1, exampleCount: 2, purpose: 'evaluation' });
    const jsonl = (await call('GET', `/v1/datasets/${ds.id}/export`, k)).body as string;
    expect(jsonl.trim().split('\n')).toHaveLength(2);
    const ev = (await call('POST', '/v1/evaluations', k, { datasetId: ds.id, system: 'rule' })).body;
    expect(ev.accuracy).toBe(1);
    expect((await call('POST', '/v1/datasets', k, { name: 'pains', task: 'pain_point_classification', purpose: 'training' })).status).toBe(403);
    const q = (await call('GET', '/v1/metrics/quality', k)).body;
    expect(q.evidenceAttachmentRate).toBe(1);
    expect(q.observations).toBeGreaterThan(0);
    const weekly = (await call('GET', '/v1/reports/weekly?end=2026-11-16T00:00:00Z', k)).body;
    expect(weekly.priceChanges.length).toBeGreaterThanOrEqual(1);
  });

  it('rate limits per key', async () => {
    const s2 = makeService().svc;
    const api = await startKnowledgeApi(s2, { host: '127.0.0.1', port: 0, adminToken: ADMIN, rateLimitPerMinute: 3 });
    const w = s2.workspaces.create('rl');
    const key = s2.workspaces.createApiKey(w.id, 'analyst', 't').secret;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(`http://127.0.0.1:${api.port}/v1/sources`, { headers: { authorization: `Bearer ${key}` } })).status);
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    expect(codes).toContain(429);
    await api.close();
    s2.close();
  });
});

describe('Phase 5 — crawler integration', () => {
  it('pages explored by Spidyy’s crawler are captured as evidence and become observations', async () => {
    const site = await startSite({
      '/': { body: productPage({ name: 'Niacinamide Serum', brand: 'GlowLab', price: 549, extra: '<a href="/sunscreen">GlowLab sunscreen serum</a>' }) },
      '/sunscreen': { body: productPage({ name: 'Sunscreen SPF50', brand: 'GlowLab', price: 399, category: 'Sunscreen' }) },
    });
    const { svc } = makeService();
    const ws = svc.workspaces.create('crawl').id;
    const { graph } = setupGraph();
    const browser = new BrowserOperator(path.join(tmp(), 'p'), tmp(), { headless: true });
    const engine = new CrawlEngine({
      graph, limits: { ...DEFAULT_LIMITS, concurrency: 1, maxResources: 5 }, allowedDomains: ['127.0.0.1'], browser, cacheDir: tmp(),
      onCapture: (c) => void svc.pipeline.ingest(ws, { url: c.url, html: c.html, title: c.title, method: c.via === 'tab' ? 'spidyy_tab' : 'spidyy_fetch', idempotencyKey: `t1:${c.nodeId}` }),
    });
    engine.frontier.setKeywords(['serum', 'sunscreen', 'glowlab']);
    engine.seed({ location: site.url + '/', kind: 'webpage', label: 'seed', parentId: null, depth: 0, source: 'test', priority: 1 });
    engine.start();
    await waitFor(() => svc.sources.listArtifacts(ws).length >= 2, 30000, 'captures');
    await engine.stop();
    await browser.close();
    await svc.worker.drain();
    const products = svc.entities.list(ws, { type: 'product' }).map((e) => e.name).sort();
    expect(products).toEqual(['Niacinamide Serum', 'Sunscreen SPF50']);
    const prices = svc.observations.list(ws, { attribute: 'price' }).map((o) => o.valueNumeric).sort();
    expect(prices).toEqual([399, 549]);
    const art = svc.sources.listArtifacts(ws)[0];
    expect(art.collectionMethod).toBe('spidyy_fetch');
    const env = await svc.pipeline.loadEnvelope(ws, art.id);
    expect(env.input.html).toContain('<html'); // original HTML preserved as evidence
    svc.close();
    await site.close();
  });
});

describe('Test 10 — operational readiness', () => {
  it('the runtime starts with migrations applied, a local workspace, and a healthy knowledge API', async () => {
    const dir = tmp();
    process.env.SPIDYY_ADMIN_TOKEN = ADMIN;
    const rt = await startRuntime({ dataDir: dir, port: 0, token: 't', helperPath: '/nonexistent', secrets: {} });
    try {
      const port = rt.manager.knowledgeApi!.port;
      const health = await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json();
      expect(health).toMatchObject({ status: 'ok', knowledgeDb: true, learningDb: true, schema: { knowledge: 2, learning: 1 }, artifactStore: 'local' });
      const info = (await rt.manager.handle({ type: 'knowledge', action: 'apiInfo', args: {} })) as { port: number };
      expect(info.port).toBe(port);
      const overview = (await rt.manager.handle({ type: 'knowledge', action: 'overview', args: {} })) as { health: { status: string } };
      expect(overview.health.status).toBe('ok');
    } finally {
      await rt.shutdown();
      delete process.env.SPIDYY_ADMIN_TOKEN;
    }
  });
});
