// End-to-end over the real WebSocket protocol: authentication, task creation, live graph events,
// verified completion — using no-model crawl mode against a local website.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import path from 'node:path';
import { startRuntime } from '../../src/runtime/server';
import type { ServerEvent } from '../../src/shared/protocol';
import type { Task } from '../../src/shared/types';
import { startSite, tmpDir, waitFor } from '../helpers';

const page = (t: string, b: string) => `<html><head><title>${t}</title></head><body><main><h1>${t}</h1>${b}</main></body></html>`;

describe('runtime over WebSocket', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  let rt: Awaited<ReturnType<typeof startRuntime>>;
  beforeAll(async () => {
    site = await startSite({
      '/': { body: page('Learning AI engineering', '<p>The best resources for learning AI engineering include courses on machine learning and LLM engineering.</p><a href="/courses">AI engineering courses</a><a href="/books">Machine learning books</a>') },
      '/courses': { body: page('Courses', '<p>The LLM engineering course covers prompting, evaluation and AI agents over 8 weeks.</p><a href="/courses/agents">AI agents engineering module</a>') },
      '/courses/agents': { body: page('Agents', '<p>Learning to build AI agents: tool use, planning and engineering evaluation.</p>') },
      '/books': { body: page('Books', '<p>Machine learning engineering books for AI engineers: Designing ML Systems.</p>') },
    });
    process.env.SPIDYY_HEADLESS = '1';
    rt = await startRuntime({ dataDir: tmpDir(), port: 0, token: 'secret-token', helperPath: path.join(__dirname, '../../dist/native/spidyy-helper'), secrets: {} });
  });
  afterAll(async () => {
    await rt.shutdown();
    await site.close();
  });

  it('stopping a task while the tab is crawling cancels it cleanly without crashing the runtime', async () => {
    let unhandled: unknown = null;
    const onUnhandled = (e: unknown) => (unhandled = e);
    process.on('unhandledRejection', onUnhandled);
    const task = rt.manager.createTask({ type: 'task.create', prompt: `Find the best resources for learning AI engineering ${site.url}/`, readDirs: [], writeDirs: [], allowedDomains: ['127.0.0.1'], allowDesktop: false, limits: { maxResources: 10, maxMinutes: 2 } });
    await waitFor(() => rt.store.listActivity(task.id).some((a) => a.title.startsWith('Crawling in tab')), 30000, 'tab crawl start');
    await rt.manager.handle({ type: 'task.stop', taskId: task.id });
    await waitFor(() => rt.store.getTask(task.id)!.status === 'cancelled', 15000, 'cancelled');
    await new Promise((r) => setTimeout(r, 500));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toBeNull();
  });

  it('rejects connections without the token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${rt.port}/?token=wrong`);
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(code).toBe(4001);
  });

  it('runs a crawl task to a verified result, streaming graph events', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${rt.port}/?token=secret-token`);
    const events: ServerEvent[] = [];
    ws.on('message', (d) => events.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ requestId: '1', command: { type: 'task.create', prompt: `Find the best resources for learning AI engineering ${site.url}/`, allowedDomains: ['127.0.0.1'], limits: { maxResources: 10, maxMinutes: 2 } } }));
    await waitFor(() => events.some((e) => e.type === 'ack' && e.requestId === '1'), 5000, 'ack');
    const task = (events.find((e) => e.type === 'ack' && e.requestId === '1') as { data: Task }).data;
    await waitFor(() => events.some((e) => e.type === 'task.updated' && e.task.id === task.id && ['completed', 'failed'].includes(e.task.status)), 90000, 'task end');
    const final = [...events].reverse().find((e) => e.type === 'task.updated' && e.task.id === task.id) as { task: Task };
    expect(final.task.error).toBeNull();
    expect(final.task.status).toBe('completed');
    const explored = new Set(events.filter((e) => e.type === 'node.upsert' && e.node.status === 'explored' && e.node.location?.startsWith(site.url)).map((e) => (e as { node: { location: string } }).node.location));
    expect(explored.size).toBeGreaterThanOrEqual(4); // discovered and explored beyond the seed
    expect(events.some((e) => e.type === 'edge.add')).toBe(true);
    expect(events.some((e) => e.type === 'evidence.add')).toBe(true);
    const report = events.find((e) => e.type === 'report') as { markdown: string };
    expect(report.markdown).toContain(`${site.url}/courses`);
    // invalid commands are rejected by schema validation
    ws.send(JSON.stringify({ requestId: '2', command: { type: 'task.create', prompt: 'x' } }));
    await waitFor(() => events.some((e) => e.type === 'error' && e.requestId === '2'), 5000, 'validation error');
    ws.close();
  });
});
