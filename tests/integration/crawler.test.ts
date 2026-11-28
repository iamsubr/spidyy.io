import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { CrawlEngine } from '../../src/runtime/crawler/engine';
import { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';
import { DEFAULT_LIMITS } from '../../src/shared/types';
import { setupGraph, startSite, tmpDir, waitFor } from '../helpers';
import { minimalPdf } from '../unit/documents.test';

const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

describe('active crawler (real HTTP)', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  beforeAll(async () => {
    site = await startSite({
      '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /private' },
      '/': { body: page('Video tools hub', '<p>An overview of AI video generation tools and their pricing plans for creators.</p><a href="/tools/alpha">Alpha video generator pricing</a> <a href="/tools/beta">Beta video generation</a> <a href="/private/admin">Admin</a> <a href="/about">About the team</a> <a href="/report.pdf">Pricing report PDF</a>') },
      '/tools/alpha': { body: page('Alpha pricing', '<p>Alpha video generation costs $12 per month for the creator plan with 4K export.</p><a href="/tools/alpha/limits">Alpha video generation limits</a> <a href="/tools/alpha/careers-team">Meet our staff</a> <a href="/">Home</a>') },
      '/tools/beta': { body: page('Beta', '<p>Beta offers video generation from text prompts; the pro plan is $30 per month.</p><a href="https://external.invalid/x">external</a>') },
      '/tools/alpha/limits': { body: page('Alpha limits', '<p>Alpha video generation is limited to 10 second clips on the creator plan.</p><a href="/tools/alpha/limits/deeper">deeper video pricing</a>') },
      '/tools/alpha/limits/deeper': { body: page('Deeper', '<p>video pricing deeper page</p>') },
      '/tools/alpha/careers-team': { body: page('Staff', '<p>staff</p>') },
      '/private/admin': { body: page('Admin', 'secret') },
      '/about': { body: page('About', '<p>We are a team.</p>') },
      '/report.pdf': { type: 'application/pdf', body: minimalPdf('Video generation pricing report 2026') },
    });
  });
  afterAll(() => site.close());

  it('explores from a seed, follows relevant links, respects robots.txt and depth, records evidence and relationships', async () => {
    const { graph, events } = setupGraph();
    const browser = new BrowserOperator(path.join(tmpDir(), 'p'), tmpDir(), { headless: true });
    const engine = new CrawlEngine({ graph, limits: { ...DEFAULT_LIMITS, maxDepth: 2, concurrency: 2, maxResources: 20 }, allowedDomains: ['127.0.0.1'], browser, cacheDir: path.join(tmpDir(), 'cache') });
    engine.frontier.setKeywords(['video', 'generation', 'pricing']);
    const seed = engine.seed({ location: site.url + '/', kind: 'webpage', label: 'seed', parentId: null, depth: 0, source: 'test', priority: 1 })!;
    engine.start();
    await waitFor(() => !engine.busy() && graph.getNode(seed.id)?.status === 'explored', 45000, 'crawl to settle');
    await engine.stop();
    await browser.close();

    const byLoc = new Map(graph.nodes().filter((n) => n.location).map((n) => [n.location!.replace(site.url, ''), n]));
    expect(byLoc.get('/')!.status).toBe('explored');
    expect(byLoc.get('/tools/alpha')!.status).toBe('explored');
    expect(byLoc.get('/tools/beta')!.status).toBe('explored');
    expect(byLoc.get('/tools/alpha/limits')!.status).toBe('explored'); // depth 2
    expect(byLoc.get('/tools/alpha/limits/deeper')!.status).toBe('skipped'); // depth 3 > max 2
    expect(byLoc.get('/tools/alpha/careers-team')!.status).toBe('discovered'); // no relevance signal → deferred, not fetched
    expect(site.hits).not.toContain('/tools/alpha/careers-team');
    expect(byLoc.get('/private/admin')!.status).toBe('blocked'); // robots.txt
    expect(byLoc.get('/report.pdf')!.status).toBe('explored'); // document followed and parsed
    expect(engine.readCached(byLoc.get('/report.pdf')!.id)).toContain('pricing report 2026');
    expect(graph.nodes().find((n) => n.location === 'https://external.invalid/x')!.status).toBe('blocked'); // outside allowed domains
    expect(site.hits).not.toContain('/private/admin');
    const ev = graph.evidence();
    expect(ev.some((e) => e.text.includes('$12 per month'))).toBe(true);
    expect(graph.edges().some((e) => e.src === byLoc.get('/')!.id && e.dst === byLoc.get('/report.pdf')!.id && e.kind === 'references')).toBe(true);
    // The UI is driven by these events:
    expect(events.filter((e) => e.type === 'node.upsert').length).toBeGreaterThan(10);
    expect(events.filter((e) => e.type === 'edge.add').length).toBeGreaterThan(5);
  });
});
