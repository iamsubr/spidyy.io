// The visible in-tab crawler on a real (headless) Chrome tab against a local site: it must load
// pages in the tab, draw the spider overlay, index links from the live DOM (including links that
// only exist after JavaScript runs), extract passages and follow links in the same tab.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { CrawlEngine } from '../../src/runtime/crawler/engine';
import { TabCrawler } from '../../src/runtime/crawler/adapters/tabCrawler';
import { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';
import { DEFAULT_LIMITS } from '../../src/shared/types';
import { setupGraph, startSite, tmpDir } from '../helpers';

const page = (t: string, body: string, script = '') => `<html><head><title>${t}</title><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'unsafe-inline'"></head><body><main><h1>${t}</h1>${body}</main><script>${script}</script></body></html>`;

describe('in-tab crawler', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  beforeAll(async () => {
    site = await startSite({
      '/': { body: page('Spider silk', '<p>Spider silk is a protein fibre spun by spiders to build webs, and silk strength varies between spider species.</p><a href="/orb-webs">Orb webs built by spiders</a><a href="#top">[1]</a>', `const a=document.createElement('a');a.href='/silk-glands';a.textContent='Silk glands of spiders';document.querySelector('main').appendChild(a);`) },
      '/orb-webs': { body: page('Orb webs', '<p>Orb weaver spiders build webs with radial threads and a sticky silk spiral.</p><a href="/">Back to spider silk</a>') },
      '/silk-glands': { body: page('Silk glands', '<p>Spiders have several silk glands that produce different silk proteins for webs.</p>') },
    });
  });
  afterAll(() => site.close());

  it('crawls pages in the visible tab, draws the spider, indexes JS links and follows them', async () => {
    const { graph } = setupGraph();
    const browser = new BrowserOperator(path.join(tmpDir(), 'p'), tmpDir(), { headless: true });
    const engine = new CrawlEngine({ graph, limits: { ...DEFAULT_LIMITS, concurrency: 0, maxResources: 5 }, allowedDomains: ['127.0.0.1'], browser, cacheDir: path.join(tmpDir(), 'c') });
    engine.frontier.setKeywords(['spider', 'silk', 'webs']);
    engine.seed({ location: site.url + '/', kind: 'webpage', label: 'seed', parentId: null, depth: 0, source: 'test', priority: 1 });
    const acts: string[] = [];
    const tab = new TabCrawler(browser, engine, graph, { checkpoint: async () => undefined, activity: (_k, t) => acts.push(t) });
    let overlay: { marks: number; extracts: number } | null = null;
    const origCrawl = tab.crawlCurrentPage.bind(tab);
    tab.crawlCurrentPage = async (n, o) => {
      const r = await origCrawl(n, o);
      const p = await browser.page();
      overlay = await p.evaluate(() => (window as unknown as { __spidyy: { stats(): { marks: number; extracts: number } } }).__spidyy.stats());
      return r;
    };
    const pages = await tab.run({ maxPages: 5, shouldStop: () => false });
    await browser.close();

    expect(pages).toBe(3);
    const explored = graph.nodes().filter((n) => n.status === 'explored' && n.location?.startsWith(site.url));
    expect(explored.map((n) => n.location!.replace(site.url, '')).sort()).toEqual(['/', '/orb-webs', '/silk-glands']);
    expect(explored.every((n) => n.meta.via === 'tab')).toBe(true);
    expect(graph.nodes().some((n) => n.location === site.url + '/silk-glands' && n.discoverySource === 'tab')).toBe(true); // JS-only link found
    expect(overlay!.marks).toBeGreaterThan(0); // spider boxed links on the live page despite the page CSP
    expect(graph.evidence().some((e) => e.text.includes('protein fibre'))).toBe(true);
    expect(acts.some((a) => a.startsWith('Tab →'))).toBe(true);
  });
});
