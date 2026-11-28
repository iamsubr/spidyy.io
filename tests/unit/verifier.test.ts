import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runCheck } from '../../src/runtime/verification/verifier';
import { setupGraph, tmpDir } from '../helpers';
import type { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';

describe('verification engine', () => {
  const browser = { isOpen: () => false, currentUrl: async () => null } as unknown as BrowserOperator;
  it('checks files on disk', async () => {
    const { graph } = setupGraph();
    const dir = tmpDir();
    const p = path.join(dir, 'out.md');
    const deps = { graph, browser, canRead: () => true, askUser: async () => true };
    expect((await runCheck('saved', { type: 'file_exists', path: p }, deps, null)).passed).toBe(false);
    fs.writeFileSync(p, 'hello');
    expect((await runCheck('saved', { type: 'file_exists', path: p }, deps, null)).passed).toBe(true);
    expect((await runCheck('c', { type: 'dir_contains', path: dir, names: ['out.md'] }, deps, null)).passed).toBe(true);
    expect((await runCheck('c', { type: 'file_contains', path: p, text: 'hell' }, deps, null)).passed).toBe(true);
    expect((await runCheck('perm', { type: 'file_exists', path: p }, { ...deps, canRead: () => false }, null)).passed).toBe(false);
  });
  it('requires cited report sources to have actually been explored', async () => {
    const { graph } = setupGraph();
    graph.ensure({ id: 'n1', kind: 'webpage', label: 'A', location: 'https://a.com/pricing', status: 'explored', depth: 0, score: 1, parentId: null, discoverySource: 't', reason: null });
    graph.ensure({ id: 'n2', kind: 'webpage', label: 'B', location: 'https://b.com/', status: 'queued', depth: 0, score: 1, parentId: null, discoverySource: 't', reason: null });
    const deps = { graph, browser, canRead: () => true, askUser: async () => true };
    const report = 'A costs $5 (https://a.com/pricing). B is great (https://b.com/).';
    const r1 = await runCheck('sourced', { type: 'report_sources_explored', min_sources: 1 }, deps, report);
    expect(r1.passed).toBe(true);
    expect(r1.detail).toMatch(/not explored: https:\/\/b\.com/);
    const r2 = await runCheck('sourced', { type: 'report_sources_explored', min_sources: 2 }, deps, report);
    expect(r2.passed).toBe(false);
  });
  it('delegates user confirmation', async () => {
    const { graph } = setupGraph();
    const r = await runCheck('ok?', { type: 'user_confirms', question: 'Is the video live?' }, { graph, browser, canRead: () => true, askUser: async () => false }, null);
    expect(r.passed).toBe(false);
  });
});
