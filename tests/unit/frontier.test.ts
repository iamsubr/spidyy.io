import { describe, expect, it } from 'vitest';
import { CrawlFrontier } from '../../src/runtime/crawler/frontier';
import { DEFAULT_LIMITS } from '../../src/shared/types';
import { setupGraph } from '../helpers';

describe('crawl frontier', () => {
  it('deduplicates by canonical URL and records edges from each parent', () => {
    const { graph, events } = setupGraph();
    const f = new CrawlFrontier(graph, DEFAULT_LIMITS, []);
    const a = f.discover({ location: 'https://a.com/x#frag', kind: 'webpage', label: 'x', parentId: null, depth: 0, source: 't', priority: 0.9 });
    const b = f.discover({ location: 'https://a.com/x?utm_source=z', kind: 'webpage', label: 'x', parentId: null, depth: 0, source: 't' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.node!.id).toBe(a.node!.id);
    const p = f.discover({ location: 'https://b.com/', kind: 'webpage', label: 'b', parentId: null, depth: 0, source: 't', priority: 0.5 });
    f.discover({ location: 'https://a.com/x', kind: 'webpage', label: 'x', parentId: p.node!.id, depth: 1, source: 't' });
    expect(graph.edges().some((e) => e.src === p.node!.id && e.dst === a.node!.id)).toBe(true);
    expect(events.filter((e) => e.type === 'node.upsert').length).toBeGreaterThanOrEqual(2);
  });

  it('applies scope rules: blocked domains, assets, depth, low value', () => {
    const { graph } = setupGraph();
    const f = new CrawlFrontier(graph, { ...DEFAULT_LIMITS, maxDepth: 2 }, ['allowed.com']);
    expect(f.discover({ location: 'https://other.com/p', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't' }).node!.status).toBe('blocked');
    expect(f.discover({ location: 'https://allowed.com/a.png', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't' }).node!.status).toBe('skipped');
    expect(f.discover({ location: 'https://allowed.com/deep', kind: 'webpage', label: '', parentId: null, depth: 3, source: 't' }).node!.status).toBe('skipped');
    expect(f.discover({ location: 'https://allowed.com/privacy', kind: 'webpage', label: '', parentId: null, depth: 1, source: 't' }).node!.status).toBe('skipped');
    expect(f.discover({ location: 'https://docs.allowed.com/guide', kind: 'webpage', label: '', parentId: null, depth: 1, source: 't' }).node!.status).toBe('queued');
  });

  it('returns highest-priority work first, respects per-domain politeness and the resource budget', () => {
    const { graph } = setupGraph();
    const f = new CrawlFrontier(graph, { ...DEFAULT_LIMITS, maxResources: 2 }, []);
    f.discover({ location: 'https://a.com/low', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't', priority: 0.2 });
    f.discover({ location: 'https://a.com/high', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't', priority: 0.9 });
    f.discover({ location: 'https://b.com/mid', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't', priority: 0.5 });
    const first = f.next()!;
    expect(first.location).toBe('https://a.com/high');
    expect(first.status).toBe('exploring');
    const second = f.next()!; // a.com is cooling down (1 req/s) → b.com next
    expect(second.location).toBe('https://b.com/mid');
    expect(f.next()).toBeNull(); // budget of 2 reached
    expect(f.budgetExhausted()).toBe(true);
  });

  it('retries retryable failures up to the limit, then marks failed', () => {
    const { graph } = setupGraph();
    const f = new CrawlFrontier(graph, { ...DEFAULT_LIMITS, retryLimit: 1 }, []);
    const { node } = f.discover({ location: 'https://a.com/flaky', kind: 'webpage', label: '', parentId: null, depth: 0, source: 't', priority: 0.9 });
    f.next();
    f.markFailed(node!.id, 'timeout', true);
    expect(graph.getNode(node!.id)!.status).toBe('queued');
    graph.patch(node!.id, { status: 'exploring', attempts: 2 });
    f.markFailed(node!.id, 'timeout', true);
    expect(graph.getNode(node!.id)!.status).toBe('failed');
  });

  it('promotes deferred resources when keywords change (AI-directed widening)', () => {
    const { graph } = setupGraph();
    const f = new CrawlFrontier(graph, DEFAULT_LIMITS, []);
    f.setKeywords(['pricing']);
    const { node } = f.discover({ location: 'https://a.com/competitors/runway', kind: 'webpage', label: 'Runway', anchorText: 'Runway', parentId: null, depth: 2, source: 't' });
    expect(node!.status).toBe('discovered');
    f.setKeywords(['pricing', 'runway']);
    expect(f.reprioritise()).toBe(1);
    expect(graph.getNode(node!.id)!.status).toBe('queued');
  });
});
