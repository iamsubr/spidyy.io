// "Claude (your login)" brain: drives the real TaskRunner + MCP host with a fake `claude` CLI
// (tests/fixtures/fake-claude.cjs) that speaks Claude Code's stream-json protocol and calls Spidyy's
// tools over the real per-task MCP endpoint. Also checks MCP host auth and the control tools.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TaskRunner } from '../../src/runtime/orchestration/taskRunner';
import { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';
import { UnsupportedAdapter } from '../../src/runtime/computer/desktop/unsupportedAdapter';
import { Mutex } from '../../src/runtime/util/async';
import { DEFAULT_SETTINGS } from '../../src/runtime/storage/db';
import { startMcpHost } from '../../src/runtime/mcp/httpServer';
import { controlToolset } from '../../src/runtime/mcp/controlTools';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeTask, setupGraph, tmpDir } from '../helpers';

const ROOT = path.resolve(__dirname, '..', '..');
const FAKE = path.join(ROOT, 'tests', 'fixtures', 'fake-claude.cjs');
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of closers) await c();
});

describe('Claude (your login) brain over MCP', () => {
  it('runs a task through the CLI session, executing Spidyy tools via MCP, and completes only after verification', async () => {
    const dir = tmpDir('spidyy-brain-');
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, 'hello from spidyy');
    const argsLog = path.join(dir, 'args.json');
    Object.assign(process.env, { FAKE_CLAUDE_ROOT: ROOT, FAKE_CLAUDE_FILE: file, FAKE_CLAUDE_ARGS: argsLog });

    const task = makeTask({ prompt: 'Read notes.txt in this folder and tell me what it says', scope: { readDirs: [dir], writeDirs: [], allowedDomains: [], allowDesktop: false, limits: { ...DEFAULT_SETTINGS.defaultLimits } } });
    const env = setupGraph(task);
    let runner: TaskRunner | null = null;
    const host = await startMcpHost({ taskToolset: (id, tok) => (id === task.id ? runner?.brainToolset(tok) ?? null : null), controlToolset: { tools: () => [], call: async () => ({ content: [] }) }, controlToken: 'ctl' });
    closers.push(host.close);
    runner = new TaskRunner(task, {
      store: env.store, bus: env.bus, browser: new BrowserOperator(path.join(env.dir, 'profile'), path.join(env.dir, 'dl'), { headless: true }),
      desktop: new UnsupportedAdapter(), desktopLock: new Mutex(), provider: null, brain: { cli: FAKE, mcpBase: host.url }, settings: DEFAULT_SETTINGS, dataDir: env.dir,
    });
    await runner.run();

    expect(task.error).toBeNull();
    expect(task.status).toBe('completed');
    expect(task.provider).toBe('claude-code');
    expect(task.summary).toContain('content seen');
    expect(task.summary).toContain('objective: received');
    expect(task.usage.inputTokens).toBeGreaterThan(0);
    const acts = env.store.listActivity(task.id).map((a) => a.title);
    expect(acts.some((t) => /Spidyy tools/.test(t))).toBe(true);
    // Claude gets no built-in tools, only Spidyy's MCP server.
    const args = JSON.parse(fs.readFileSync(argsLog, 'utf8')) as string[];
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__spidyy');
    // The per-task endpoint is closed once the task ends.
    expect(runner.brainToolset('anything')).toBeNull();
  }, 60_000);

  it('rejects MCP requests without the right token, from browsers, and for unknown tasks', async () => {
    const host = await startMcpHost({ taskToolset: () => null, controlToolset: { tools: () => [], call: async () => ({ content: [] }) }, controlToken: 'secret-token' });
    closers.push(host.close);
    const post = (p: string, headers: Record<string, string> = {}) => fetch(host.url + p, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await post('/mcp/control')).status).toBe(401);
    expect((await post('/mcp/control', { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await post('/mcp/control', { authorization: 'Bearer secret-token', origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/mcp/task/task_x', { authorization: 'Bearer secret-token' })).status).toBe(401);
  });

  it('exposes control tools that create and report Spidyy tasks', async () => {
    const env = setupGraph(makeTask());
    const created: unknown[] = [];
    const manager = {
      async handle(cmd: { type: string }) {
        created.push(cmd);
        const t = makeTask({ prompt: (cmd as { prompt?: string }).prompt || 'x', status: 'running' });
        env.store.saveTask(t);
        return t;
      },
    };
    const host = await startMcpHost({ taskToolset: () => null, controlToolset: controlToolset(manager as never, env.store), controlToken: 'tok' });
    closers.push(host.close);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(host.url + '/mcp/control'), { requestInit: { headers: { Authorization: 'Bearer tok' } } }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['spidyy_run_task', 'spidyy_task_status', 'spidyy_get_report', 'spidyy_send_message', 'spidyy_stop_task', 'spidyy_list_tasks']));
    const res = await client.callTool({ name: 'spidyy_run_task', arguments: { prompt: 'Audit our YouTube channel', mode: 'social' } });
    expect(JSON.stringify(res.content)).toContain('Started Spidyy task');
    expect(created[0]).toMatchObject({ type: 'task.create', prompt: 'Audit our YouTube channel', mode: 'social' });
    const list = await client.callTool({ name: 'spidyy_list_tasks', arguments: {} });
    expect(JSON.stringify(list.content)).toContain('Audit our YouTube channel');
    await client.close();
  });
});
