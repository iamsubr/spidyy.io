import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Store } from '../src/runtime/storage/db';
import { EventBus } from '../src/runtime/events/bus';
import { TaskGraph } from '../src/runtime/crawler/graph';
import type { Task } from '../src/shared/types';
import { DEFAULT_LIMITS } from '../src/shared/types';
import type { ServerEvent } from '../src/shared/protocol';

export function tmpDir(prefix = 'spidyy-test-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task_' + Math.random().toString(36).slice(2),
    prompt: 'test task',
    status: 'created',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    scope: { readDirs: [], writeDirs: [], allowedDomains: [], allowDesktop: false, limits: { ...DEFAULT_LIMITS } },
    plan: null,
    provider: null,
    model: null,
    summary: null,
    reportPath: null,
    error: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...overrides,
  };
}

export function setupGraph(task = makeTask()) {
  const dir = tmpDir();
  const store = new Store(dir);
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  store.saveTask(task);
  const graph = new TaskGraph(task.id, store, bus);
  return { dir, store, bus, graph, task, events };
}

/** Tiny local website for crawler tests. */
export function startSite(pages: Record<string, { status?: number; type?: string; body: string | Buffer }>): Promise<{ url: string; close: () => Promise<void>; hits: string[] }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url || '');
    const p = pages[(req.url || '/').split('?')[0]];
    if (!p) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(p.status || 200, { 'content-type': p.type || 'text/html; charset=utf-8' });
    res.end(p.body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, hits, close: () => new Promise((r) => server.close(() => r())) });
    }),
  );
}

export async function waitFor(fn: () => boolean, timeoutMs = 20000, label = 'condition'): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}
