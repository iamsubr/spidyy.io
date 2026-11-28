// Acceptance tests 1–9 for the Market Knowledge & Learning Engine (no AI API keys needed).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { makeService, productPage, SAMPLE_URL } from './fixtures';
import { MockModelProvider } from '../../src/runtime/knowledge/cognitive/mockProvider';
import { LlmExtractor } from '../../src/runtime/knowledge/cognitive/llmExtractor';
import { S3ArtifactStore } from '../../src/runtime/knowledge/storage/artifactStore';
import { normalizeName } from '../../src/runtime/knowledge/repo/entities';

const D = (s: string) => new Date(s).toISOString();

describe('Test 1 — ingest and persist', () => {
  it('stores the raw capture, metadata, source, crawl run and structured observations', async () => {
    const { svc, dir } = makeService();
    const ws = svc.workspaces.create('Acme Agency').id;
    const r = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Vitamin C Serum 30ml', brand: 'GlowLab', price: 499, rating: 4.1 }), method: 'spidyy_fetch', capturedAt: D('2026-11-01') }, { processNow: true });
    expect(r.duplicate).toBe(false);
    // Storage A: original evidence bytes, content-addressed, checksum-verified on read
    expect(fs.existsSync(path.join(dir, 'objects', r.artifact.storageKey))).toBe(true);
    const { input } = await svc.pipeline.loadEnvelope(ws, r.artifact.id);
    expect(input.html).toContain('application/ld+json');
    expect(r.artifact.contentHash).toMatch(/^[a-f0-9]{64}$/);
    // Source + crawl run
    expect(svc.sources.list(ws)[0].baseUrl).toBe('https://glowlab.example');
    expect(svc.sources.getRun(ws, r.crawlRunId).status).toBe('succeeded');
    // Storage B: entities and observations with provenance
    const product = svc.entities.list(ws, { type: 'product' })[0];
    expect(product.name).toBe('Vitamin C Serum 30ml');
    expect(svc.entities.list(ws, { type: 'brand' })[0].name).toBe('GlowLab');
    const price = svc.observations.list(ws, { entityId: product.id, attribute: 'price' })[0];
    expect(price.valueNumeric).toBe(499);
    expect(price.rawArtifactId).toBe(r.artifact.id);
    expect(price.sourceUrl).toBe(SAMPLE_URL);
    expect(price.extractionVersion).toBe('rule@1');
    expect(r.process!.newObservations).toBeGreaterThanOrEqual(3); // listing, price, availability, rating
    expect(svc.observations.events(ws).some((e) => e.eventType === 'new_product')).toBe(true);
    svc.close();
  });
});

describe('Test 2 — historical market memory', () => {
  it('keeps every price observation and reconstructs the timeline with previous values', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('Brand team').id;
    for (const [d, p] of [['2026-11-01', 499], ['2026-11-08', 479], ['2026-11-15', 449]] as const) {
      await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Vitamin C Serum 30ml', brand: 'GlowLab', price: p }), method: 'spidyy_fetch', capturedAt: D(d) }, { processNow: true });
    }
    const product = svc.entities.list(ws, { type: 'product' })[0];
    const tl = svc.observations.timeline(ws, product.id, 'price');
    expect(tl.map((t) => t.value)).toEqual([499, 479, 449]);
    expect(tl.map((t) => t.previousValue)).toEqual([null, 499, 479]);
    expect(tl.map((t) => t.observedAt.slice(0, 10))).toEqual(['2026-11-01', '2026-11-08', '2026-11-15']);
    expect(new Set(tl.map((t) => t.rawArtifactId)).size).toBe(3); // three distinct evidence snapshots
    const changes = svc.observations.events(ws, { entityId: product.id, types: ['price_decrease'] });
    expect(changes.map((c) => c.magnitude)).toEqual([-4.01, -6.26]);
    svc.close();
  });
});

describe('Test 3 — evidence-backed intelligence', () => {
  it('generates an insight with observation ids, sources, timestamps, reasoning sections and confidence', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('Brand team').id;
    for (const [d, p] of [['2026-11-01', 499], ['2026-11-08', 479], ['2026-11-15', 449]] as const) {
      await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Vitamin C Serum 30ml', brand: 'GlowLab', price: p }), method: 'spidyy_fetch', capturedAt: D(d) }, { processNow: true });
    }
    const product = svc.entities.list(ws, { type: 'product' })[0];
    const ins = await svc.insights.pricing(ws, product.id, { from: D('2026-11-01'), to: D('2026-11-20') });
    expect(ins.kind).toBe('pricing_trend');
    expect(ins.observedFacts.length).toBeGreaterThanOrEqual(3);
    for (const f of ins.observedFacts) expect(f.observationIds.length).toBeGreaterThan(0);
    expect(ins.evidence.filter((e) => e.role === 'support')).toHaveLength(3);
    const ev = svc.observations.evidence(ws, ins.evidence[0].observationId);
    expect(ev.artifact?.url).toBe(SAMPLE_URL);
    expect(ev.observation.observedAt).toBeTruthy();
    expect(ins.interpretation).toMatch(/Repeated price cuts/);
    expect(ins.hypotheses.length).toBeGreaterThan(0);
    expect(ins.limitations.length).toBeGreaterThan(0);
    expect(ins.confidenceScore).toBeGreaterThan(0);
    expect(ins.confidenceBreakdown).toMatchObject({ evidenceCount: 3, sourceCount: 1 });
    expect(ins.comparisonPeriod?.current.from).toBeTruthy();
    expect(ins.generator).toBe('analytics@1');
    svc.close();
  });

  it('a model may add interpretation, but uncited hypotheses are dropped and facts stay deterministic', async () => {
    const provider = new MockModelProvider('mock-analyst', () => ({
      interpretation: 'GlowLab appears to be cutting prices steadily.',
      hypotheses: [{ text: 'Responding to a rival', factIndexes: [1] }, { text: 'Invented claim with a bad citation', factIndexes: [99] }],
      recommendations: [{ text: 'Benchmark your serum price', factIndexes: [0, 1] }],
      limitations: ['Small sample'],
    }));
    const { svc } = makeService(provider);
    const ws = svc.workspaces.create('Brand team').id;
    for (const [d, p] of [['2026-11-01', 499], ['2026-11-08', 449]] as const) {
      await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Vitamin C Serum 30ml', brand: 'GlowLab', price: p }), method: 'spidyy_fetch', capturedAt: D(d) }, { processNow: true });
    }
    const product = svc.entities.list(ws, { type: 'product' })[0];
    const ins = await svc.insights.pricing(ws, product.id, { from: D('2026-11-01'), to: D('2026-11-20') });
    expect(ins.generator).toBe('llm:mock-analyst');
    expect(ins.promptVersion).toBe('narrative-v1');
    expect(ins.hypotheses).toEqual(['Responding to a rival [facts 1]']);
    expect(ins.observedFacts[1].text).toContain('₹499');
    expect(svc.ops.quality(ws).llm.tokensIn).toBeGreaterThan(0);
    svc.close();
  });
});

describe('Test 4 — workspace isolation (repository level)', () => {
  it('records from one workspace are invisible to another', async () => {
    const { svc } = makeService();
    const a = svc.workspaces.create('A').id, b = svc.workspaces.create('B').id;
    const r = await svc.pipeline.ingest(a, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 499 }), method: 'manual' }, { processNow: true });
    const obsId = svc.observations.list(a)[0].id;
    expect(() => svc.sources.getArtifact(b, r.artifact.id)).toThrow(/not found/);
    expect(() => svc.observations.get(b, obsId)).toThrow(/not found/);
    expect(svc.observations.list(b)).toHaveLength(0);
    expect(svc.observations.search(b, 'serum')).toHaveLength(0);
    expect(svc.observations.search(a, 'serum').length).toBeGreaterThan(0);
    await expect(svc.insights.pricing(b, svc.entities.list(a, { type: 'product' })[0].id, { from: D('2020-01-01'), to: D('2030-01-01') })).rejects.toThrow(/not found/);
    svc.close();
  });
});

describe('Test 5 — duplicate handling', () => {
  it('identical content ingested repeatedly creates one artifact and no duplicate events', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    const html = productPage({ name: 'Serum', brand: 'GlowLab', price: 499 });
    const first = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html, method: 'spidyy_fetch', capturedAt: D('2026-11-01') }, { processNow: true });
    const obsBefore = svc.observations.list(ws).length;
    const eventsBefore = svc.observations.events(ws).length;
    for (let i = 0; i < 3; i++) {
      const again = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html, method: 'spidyy_fetch', capturedAt: D('2026-11-02') }, { processNow: true });
      expect(again.duplicate).toBe(true);
      expect(again.artifact.id).toBe(first.artifact.id);
    }
    expect(svc.sources.listArtifacts(ws)).toHaveLength(1);
    const seen = svc.sources.getArtifact(ws, first.artifact.id);
    expect(seen.seenCount).toBe(4); // re-sightings are recorded without duplicating evidence
    expect(seen.lastSeenAt!.slice(0, 10)).toBe('2026-11-02');
    expect(svc.observations.list(ws)).toHaveLength(obsBefore);
    expect(svc.observations.events(ws)).toHaveLength(eventsBefore);
    // re-processing the same artifact with the same extractor version is a no-op
    const p = await svc.pipeline.process(ws, first.artifact.id, 'rule');
    expect(p.skipped).toBe(true);
    // idempotency keys reuse the same crawl run
    const k1 = svc.sources.startRun(ws, { sourceId: null, method: 'api_push', idempotencyKey: 'batch-42' });
    const k2 = svc.sources.startRun(ws, { sourceId: null, method: 'api_push', idempotencyKey: 'batch-42' });
    expect(k2.reused).toBe(true);
    expect(k2.run.id).toBe(k1.run.id);
    svc.close();
  });
});

describe('Test 6 — reprocessing with a new extraction version', () => {
  it('keeps raw evidence and old observations (superseded) and records processing history', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    const r = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 499 }), method: 'manual' }, { processNow: true });
    const bytesBefore = await svc.store.get(r.artifact.storageKey);
    const v1Price = svc.observations.list(ws, { attribute: 'price' })[0];
    // A "v2" LLM extractor via the mock provider reads the same evidence differently (price incl. a pack offer)
    const provider = new MockModelProvider('mock-extractor', () => ({ signals: [{ entity: { type: 'product', name: 'Serum', brand: 'GlowLab' }, eventType: 'price', attribute: 'price', value: 499, unit: 'INR', quote: 'Now ₹499', confidence: 0.9 }] }));
    svc.pipeline.setExtractor('rule', Object.assign(Object.create(Object.getPrototypeOf(svc.pipeline.getExtractor('rule'))), svc.pipeline.getExtractor('rule'), { version: '2' }));
    const p2 = await svc.pipeline.process(ws, r.artifact.id, 'rule');
    expect(p2.skipped).toBe(false);
    svc.pipeline.setExtractor('llm', new LlmExtractor(provider));
    const p3 = await svc.pipeline.process(ws, r.artifact.id, 'llm');
    expect(p3.newObservations).toBe(1);
    // raw evidence untouched
    expect((await svc.store.get(r.artifact.storageKey)).equals(bytesBefore)).toBe(true);
    // processing history
    const runs = svc.ops.runsForArtifact(ws, r.artifact.id);
    expect(runs.map((x) => `${x.extractor}@${x.extractionVersion}`)).toEqual(['rule@1', 'rule@2', 'llm@mock-extractor:extract-v1']);
    expect(runs.every((x) => x.status === 'succeeded')).toBe(true);
    // v1 observation preserved but superseded; active timeline counts each fact once per version family
    const all = svc.observations.list(ws, { attribute: 'price', includeRejected: true });
    expect(all.find((o) => o.id === v1Price.id)!.validationStatus).toBe('superseded');
    expect(all.filter((o) => o.extractionVersion === 'rule@2')[0].supersedesId).toBe(v1Price.id);
    svc.close();
  });
});

describe('Test 7 — learning feedback', () => {
  it('stores a correction, updates memory without losing history, and creates a candidate example', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    await svc.pipeline.ingest(ws, {
      url: 'https://reviews.example/glowlab-serum', method: 'manual', hints: { product: 'Serum', brand: 'GlowLab', category: 'Face Serum' },
      items: [{ kind: 'review', text: 'The bottle arrived but it burned my skin and caused redness.', rating: 1, date: '2026-11-10' }],
    }, { processNow: true });
    const pain = svc.observations.list(ws, { attribute: 'pain_point' })[0];
    expect(pain.newValue).toBe('skin irritation');
    // reviewer says it's mislabelled: should be packaging, not irritation (deliberately contrived)
    const r = svc.submitFeedback(ws, { targetType: 'observation', targetId: pain.id, verdict: 'incorrect', correction: { painPoint: 'packaging leak or damage' }, reviewer: 'analyst@acme', note: 'test correction' });
    expect(r.feedback.verdict).toBe('incorrect');
    expect(r.example?.status).toBe('candidate');
    expect(r.example?.task).toBe('pain_point_classification');
    expect(r.example?.expectedOutput).toEqual({ painPoint: 'packaging leak or damage' });
    expect(r.example?.input.text).toContain('burned my skin');
    expect(svc.observations.get(ws, pain.id).validationStatus).toBe('rejected');
    const corrected = svc.observations.get(ws, r.correctedObservationId!);
    expect(corrected.newValue).toBe('packaging leak or damage');
    expect(corrected.supersedesId).toBe(pain.id);
    expect(corrected.extractionVersion).toBe('human:analyst@acme');
    expect(svc.learning.listFeedback(ws, { targetId: pain.id })).toHaveLength(1);
    svc.close();
  });
});

describe('Test 8 — evaluation dataset', () => {
  it('approved examples become a versioned JSONL dataset; evaluation scores a system; training export needs consent', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    const reviews = ['It caused itching and a rash', 'Delivery was late, still not delivered', 'Smells awful honestly', 'Package arrived with a broken pump and leaked'];
    await svc.pipeline.ingest(ws, { url: 'https://reviews.example/x', method: 'manual', hints: { product: 'Serum', brand: 'GlowLab' }, items: reviews.map((t) => ({ kind: 'review' as const, text: t })) }, { processNow: true });
    const pains = svc.observations.list(ws, { attribute: 'pain_point' });
    expect(pains.length).toBe(4);
    for (const p of pains) svc.submitFeedback(ws, { targetType: 'observation', targetId: p.id, verdict: 'correct', reviewer: 'r1' });
    const examples = svc.learning.listExamples(ws, { task: 'pain_point_classification' });
    expect(examples).toHaveLength(4);
    // candidates cannot enter a dataset until approved
    await expect(svc.learning.createDataset(ws, { name: 'pain-points', task: 'pain_point_classification', purpose: 'evaluation', createdBy: 'r1', trainingExportAllowed: false })).rejects.toThrow(/no approved/);
    examples.slice(0, 3).forEach((e) => svc.learning.validateExample(ws, e.id, true, 'lead'));
    svc.learning.validateExample(ws, examples[3].id, false, 'lead');
    const ds1 = await svc.learning.createDataset(ws, { name: 'pain-points', task: 'pain_point_classification', purpose: 'evaluation', createdBy: 'lead', trainingExportAllowed: false });
    expect(ds1.version).toBe(1);
    expect(ds1.exampleCount).toBe(3);
    const lines = (await svc.learning.exportJsonl(ws, ds1.id)).toString().trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toHaveProperty('expected_output.painPoint');
    const ds2 = await svc.learning.createDataset(ws, { name: 'pain-points', task: 'pain_point_classification', purpose: 'evaluation', createdBy: 'lead', trainingExportAllowed: false });
    expect(ds2.version).toBe(2);
    const run = await svc.learning.evaluate(ws, ds1.id, svc.systemUnderTest('rule'));
    expect(run.total).toBe(3);
    expect(run.accuracy).toBe(1);
    expect(svc.learning.evaluationRuns(ws, ds1.id)).toHaveLength(1);
    // training export requires explicit workspace consent
    await expect(svc.learning.createDataset(ws, { name: 'pp-train', task: 'pain_point_classification', purpose: 'training', createdBy: 'lead', trainingExportAllowed: svc.workspaces.get(ws).trainingExportAllowed })).rejects.toThrow(/not authorised/);
    svc.workspaces.update(ws, { trainingExportAllowed: true });
    const tr = await svc.learning.createDataset(ws, { name: 'pp-train', task: 'pain_point_classification', purpose: 'training', createdBy: 'lead', trainingExportAllowed: true });
    const msg = JSON.parse((await svc.learning.exportJsonl(ws, tr.id)).toString().split('\n')[0]);
    expect(msg.messages.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant']);
    svc.close();
  });
});

describe('Test 9 — no external API dependency', () => {
  it('the full pipeline runs with the rule extractor and a mock provider, without any network', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('network disabled in this test'))) as typeof fetch;
    try {
      const provider = new MockModelProvider('mock', () => ({ signals: [] }));
      const { svc } = makeService(provider);
      const ws = svc.workspaces.create('Offline').id;
      const r = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 399 }), method: 'manual' });
      expect(r.jobId).toBeTruthy();
      expect(await svc.worker.drain()).toBe(1);
      expect(svc.observations.list(ws, { attribute: 'price' })[0].valueNumeric).toBe(399);
      expect(svc.ops.jobStats(ws)).toMatchObject({ succeeded: 1, failed: 0 });
      svc.close();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('knowledge engine components', () => {
  it('entity resolution normalises names and merges near-duplicates', () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    const a = svc.entities.resolve(ws, { type: 'brand', name: 'GlowLab Pvt. Ltd.' });
    const b = svc.entities.resolve(ws, { type: 'brand', name: 'glowlab' });
    expect(b.entity.id).toBe(a.entity.id);
    expect(b.matchedBy).toBe('exact');
    const brand = a.entity.id;
    const p1 = svc.entities.resolve(ws, { type: 'product', name: 'Vitamin C Face Serum 30ml', parentId: brand });
    const p2 = svc.entities.resolve(ws, { type: 'product', name: 'Vitamin C Face Serum', parentId: brand });
    expect(p2.entity.id).toBe(p1.entity.id);
    expect(p2.matchedBy).toBe('fuzzy');
    expect(normalizeName('The Derma Co.™ India')).toBe('derma');
    svc.close();
  });

  it('contradictions are detected across sources and surface in pricing insights', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 499 }), method: 'manual', capturedAt: D('2026-11-10T08:00:00Z') }, { processNow: true });
    await svc.pipeline.ingest(ws, { url: 'https://marketplace.example/glowlab-serum', html: productPage({ name: 'Serum', brand: 'GlowLab', price: 429 }), method: 'manual', capturedAt: D('2026-11-10T12:00:00Z') }, { processNow: true });
    const found = svc.analyst.detectContradictions(ws);
    expect(found).toHaveLength(1);
    const product = svc.entities.list(ws, { type: 'product' })[0];
    const ins = await svc.insights.pricing(ws, product.id, { from: D('2026-11-01'), to: D('2026-11-30') });
    expect(ins.evidence.some((e) => e.role === 'contradict')).toBe(true);
    expect(ins.limitations.join(' ')).toMatch(/conflicting/);
    expect(ins.confidenceBreakdown.consistency).toBeLessThan(1);
    svc.close();
  });

  it('pain-point trends, weekly report, alerts and opportunity heatmap come from stored evidence', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    const end = new Date('2026-11-21T00:00:00Z');
    const lastWeek = ['2026-11-08', '2026-11-09'], thisWeek = ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19'];
    const items = [...lastWeek.map((d) => ({ kind: 'review' as const, text: 'This caused irritation on my cheeks', date: d })), ...thisWeek.map((d) => ({ kind: 'review' as const, text: 'Terrible burning sensation and redness', date: d }))];
    await svc.pipeline.ingest(ws, { url: 'https://reviews.example/serums', method: 'manual', hints: { product: 'Serum', brand: 'GlowLab', category: 'Face Serum' }, items }, { processNow: true });
    for (const [d, p] of [['2026-11-08', 499], ['2026-11-16', 449]] as const) await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: p }), method: 'manual', capturedAt: D(d) }, { processNow: true });
    const report = await svc.reports.weekly(ws, end);
    expect(report.priceChanges).toHaveLength(1);
    expect(report.painPoints[0]).toMatchObject({ label: 'skin irritation', current: 5, previous: 2, growthPct: 150 });
    expect(report.insightIds.length).toBeGreaterThanOrEqual(2);
    expect(report.markdown).toContain('Weekly market intelligence');
    const heat = svc.analyst.opportunityHeatmap(ws, report.period);
    expect(heat[0]).toMatchObject({ category: 'Face Serum', painPoint: 'skin irritation', mentions: 5 });
    const alerts = svc.reports.alerts(ws, D('2026-11-14'));
    expect(alerts.some((a) => a.type === 'price_decrease')).toBe(true);
    svc.close();
  });

  it('S3 adapter produces AWS-documented SigV4 presigned URLs', () => {
    // Example from the AWS docs "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)".
    const s3 = new S3ArtifactStore({ endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }, () => new Date('2013-05-24T00:00:00Z'));
    const url = s3.presign('test.txt', 86400);
    expect(url).toContain('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  });

  it('job queue retries with backoff and fails permanently after max attempts', async () => {
    const { svc } = makeService();
    const ws = svc.workspaces.create('A').id;
    svc.ops.enqueue(ws, 'process_artifact', { artifactId: 'art_missing', extractor: 'rule' }, { maxAttempts: 2 });
    await svc.worker.drain();
    expect(svc.ops.jobStats(ws)).toMatchObject({ queued: 1, failed: 0 });
    svc.db.prepare("UPDATE jobs SET run_after = '2000-01-01T00:00:00Z'").run();
    await svc.worker.drain();
    expect(svc.ops.jobStats(ws)).toMatchObject({ queued: 0, failed: 1 });
    svc.close();
  });

  it('retention purges old raw evidence and workspace deletion removes everything', async () => {
    const { svc, dir } = makeService();
    const ws = svc.workspaces.create('A', { retentionDays: 30 }).id;
    const old = await svc.pipeline.ingest(ws, { url: SAMPLE_URL, html: productPage({ name: 'Serum', brand: 'GlowLab', price: 499 }), method: 'manual', capturedAt: D('2020-01-01') }, { processNow: true });
    const r = await svc.applyRetention(ws);
    expect(r.deletedArtifacts).toBe(1);
    expect(fs.existsSync(path.join(dir, 'objects', old.artifact.storageKey))).toBe(false);
    expect(svc.observations.list(ws).length).toBeGreaterThan(0); // knowledge keeps its provenance metadata
    await svc.deleteWorkspace(ws);
    expect(() => svc.workspaces.get(ws)).toThrow();
    expect(svc.db.prepare('SELECT COUNT(*) n FROM market_observations WHERE workspace_id = ?').get(ws)).toMatchObject({ n: 0 });
    svc.close();
  });
});
