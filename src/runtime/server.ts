// Local execution runtime entry point. Exposes an authenticated WebSocket on 127.0.0.1 for the
// desktop UI. Spawned by Electron's main process (or run standalone for development/testing).
import { WebSocketServer, type WebSocket } from 'ws';
import path from 'node:path';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { commandSchema, type ServerEvent } from '../shared/protocol';
import { Store } from './storage/db';
import { EventBus } from './events/bus';
import { TaskManager } from './orchestration/taskManager';
import { logger } from './util/log';
import { KnowledgeService, LOCAL_WORKSPACE_ID } from './knowledge/service';
import { loadKnowledgeConfig } from './knowledge/config';
import { startKnowledgeApi } from './knowledge/api/http';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startMcpHost } from './mcp/httpServer';
import { controlToolset } from './mcp/controlTools';
import { ENDPOINT_FILE } from './mcp/stdio';

const VERSION = '0.1.0';

export interface RuntimeOptions {
  dataDir: string;
  port: number;
  token: string;
  helperPath: string;
  secrets: { anthropic?: string; openai?: string; gemini?: string };
}

export async function startRuntime(opts: RuntimeOptions) {
  const store = new Store(opts.dataDir);
  const bus = new EventBus();
  const manager = new TaskManager(store, bus, opts.dataDir, opts.secrets, opts.helperPath);
  // Market Knowledge & Learning Engine (local-first). Failure to start never blocks the operator.
  let knowledgeApi: { port: number; close: () => Promise<void> } | null = null;
  try {
    const kcfg = loadKnowledgeConfig(process.env, opts.dataDir);
    const kb = new KnowledgeService(kcfg, manager.makeProvider(store.getSettings()));
    kb.workspaces.ensure(LOCAL_WORKSPACE_ID, 'This computer');
    kb.start();
    manager.knowledge = kb;
    if (process.env.SPIDYY_API_DISABLED !== '1') {
      knowledgeApi = await startKnowledgeApi(kb, { host: kcfg.apiHost, port: kcfg.apiPort, adminToken: kcfg.adminToken, rateLimitPerMinute: kcfg.rateLimitPerMinute });
      manager.knowledgeApi = knowledgeApi;
      logger.info('knowledge api listening', { host: kcfg.apiHost, port: knowledgeApi.port, adminTokenConfigured: !!kcfg.adminToken });
    }
  } catch (e) {
    logger.error('knowledge engine failed to start', { error: String(e) });
  }
  // MCP: per-task tools for the "Claude (your login)" brain, and control tools for Claude itself.
  let mcpHost: { port: number; url: string; close: () => Promise<void> } | null = null;
  const endpointFile = path.join(opts.dataDir, ENDPOINT_FILE);
  try {
    const controlToken = randomBytes(24).toString('hex');
    mcpHost = await startMcpHost({ taskToolset: (id, tok) => manager.taskToolset(id, tok), controlToolset: controlToolset(manager, store), controlToken }, Number(process.env.SPIDYY_MCP_PORT || 0));
    manager.mcpBase = mcpHost.url;
    if (process.env.SPIDYY_MCP_ENDPOINT_FILE !== '0') {
      fs.writeFileSync(endpointFile, JSON.stringify({ url: mcpHost.url, token: controlToken, pid: process.pid }), { mode: 0o600 });
      fs.chmodSync(endpointFile, 0o600);
    }
    logger.info('mcp host listening', { port: mcpHost.port });
  } catch (e) {
    logger.error('mcp host failed to start', { error: String(e) });
  }
  manager.refreshClaude().catch(() => undefined);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: opts.port, maxPayload: 2 * 1024 * 1024 });
  const clients = new Set<WebSocket>();
  const expected = Buffer.from(opts.token);

  bus.subscribe((ev) => {
    const data = JSON.stringify(ev);
    for (const c of clients) if (c.readyState === c.OPEN && (ev.type !== 'frame' || c.bufferedAmount < 4 * 1024 * 1024)) c.send(data);
  });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const got = Buffer.from(url.searchParams.get('token') || '');
    const origin = req.headers.origin || '';
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      ws.close(4001, 'unauthorised');
      return;
    }
    if (origin && !/^(file:\/\/|http:\/\/localhost:5173|http:\/\/127\.0\.0\.1:5173|null)/.test(origin)) {
      ws.close(4003, 'origin not allowed');
      return;
    }
    clients.add(ws);
    const send = (ev: ServerEvent) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(ev));
    send({ type: 'hello', version: VERSION, providers: manager.providerStatus() });
    ws.on('close', () => clients.delete(ws));
    ws.on('message', async (raw) => {
      let requestId: string | undefined;
      try {
        const env = JSON.parse(String(raw));
        requestId = typeof env.requestId === 'string' ? env.requestId : undefined;
        const cmd = commandSchema.parse(env.command);
        const data = await manager.handle(cmd);
        send({ type: 'ack', requestId, data });
      } catch (e) {
        send({ type: 'error', requestId, message: (e as Error).message });
      }
    });
  });

  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const address = wss.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  logger.info('runtime listening', { port });

  // Secrets can be (re)delivered by the parent process over the IPC channel — never via WebSocket.
  process.on('message', (msg: unknown) => {
    const m = msg as { type?: string; secrets?: { anthropic?: string | null; openai?: string | null; gemini?: string | null } };
    if (m?.type === 'secrets' && m.secrets) {
      manager.setSecrets({
        ...('anthropic' in m.secrets ? { anthropic: m.secrets.anthropic || undefined } : {}),
        ...('openai' in m.secrets ? { openai: m.secrets.openai || undefined } : {}),
        ...('gemini' in m.secrets ? { gemini: m.secrets.gemini || undefined } : {}),
      });
      bus.publish({ type: 'settings', settings: store.getSettings(), providers: manager.providerStatus() });
    }
  });

  const shutdown = async () => {
    await knowledgeApi?.close().catch(() => undefined);
    await mcpHost?.close().catch(() => undefined);
    try {
      const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8')) as { pid?: number };
      if (cur.pid === process.pid) fs.unlinkSync(endpointFile);
    } catch {
      /* already gone */
    }
    manager.knowledge?.close();
    wss.close();
    await manager.shutdown();
    store.close();
  };
  return { port, manager, store, bus, shutdown, mcpUrl: mcpHost?.url ?? null };
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => logger.error('unhandled rejection (contained)', { error: String(e) }));
  const dataDir = process.env.SPIDYY_DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'Spidyy');
  const token = process.env.SPIDYY_TOKEN || 'dev-token';
  startRuntime({
    dataDir,
    port: Number(process.env.SPIDYY_PORT || 0),
    token,
    helperPath: process.env.SPIDYY_HELPER || path.join(__dirname, '..', 'native', 'spidyy-helper'),
    secrets: { anthropic: process.env.SPIDYY_ANTHROPIC_KEY || process.env.ANTHROPIC_API_KEY, openai: process.env.SPIDYY_OPENAI_KEY || process.env.OPENAI_API_KEY, gemini: process.env.SPIDYY_GEMINI_KEY || process.env.GEMINI_API_KEY },
  })
    .then(({ port, shutdown }) => {
      // Tell the parent which port we bound (stdout is reserved for this handshake line).
      process.stdout.write(JSON.stringify({ ready: true, port }) + '\n');
      process.send?.({ type: 'ready', port });
      const stop = () => shutdown().finally(() => process.exit(0));
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      process.on('disconnect', stop);
    })
    .catch((e) => {
      logger.error('runtime failed to start', { error: String(e) });
      process.exit(1);
    });
}
