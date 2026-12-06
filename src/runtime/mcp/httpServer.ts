// Spidyy's MCP endpoints, served by the runtime on 127.0.0.1 (Streamable HTTP, stateless):
//   /mcp/task/<taskId>  — the running task's Spidyy tools, for the "Claude (your login)" brain.
//                         Auth: a per-task bearer token minted when the brain starts.
//   /mcp/control        — tools that let Claude (e.g. Claude Code with Spidyy registered as an MCP
//                         server) create, watch, steer and stop Spidyy tasks.
//                         Auth: the runtime's control token.
// Approvals are never exposed: consequential actions still wait for the user in the Spidyy app.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../util/log';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface McpToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
}
export interface McpToolset {
  tools(): McpTool[];
  call(name: string, input: Record<string, unknown>): Promise<McpToolResult>;
}

export interface McpHostDeps {
  /** Toolset for a task, if `token` is that task's brain token. */
  taskToolset(taskId: string, token: string): McpToolset | null;
  controlToolset: McpToolset;
  controlToken: string;
}

function safeEq(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function buildServer(name: string, set: McpToolset) {
  const server = new Server({ name, version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: set.tools() as never }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return (await set.call(req.params.name, (req.params.arguments || {}) as Record<string, unknown>)) as never;
    } catch (e) {
      return { content: [{ type: 'text', text: `${req.params.name} failed: ${(e as Error).message}` }], isError: true } as never;
    }
  });
  return server;
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new Error('request too large');
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

export async function startMcpHost(deps: McpHostDeps, port = 0): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const srv = http.createServer(async (req, res) => {
    try {
      // Browsers must never reach this (DNS rebinding / CSRF): no Origin, loopback Host only.
      const host = String(req.headers.host || '').replace(/:\d+$/, '');
      if (req.headers.origin || !['127.0.0.1', 'localhost'].includes(host)) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      let set: McpToolset | null = null;
      let name = 'spidyy';
      const m = url.pathname.match(/^\/mcp\/task\/([\w-]+)$/);
      if (m) {
        set = deps.taskToolset(m[1], token);
        name = 'spidyy-task';
      } else if (url.pathname === '/mcp/control' && deps.controlToken && safeEq(token, deps.controlToken)) set = deps.controlToolset;
      else if (url.pathname !== '/mcp/control' && !m) {
        res.writeHead(404).end();
        return;
      }
      if (!set) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorised' }));
        return;
      }
      if (req.method !== 'POST') {
        // Stateless server: no standalone SSE stream / session deletion.
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const body = await readBody(req);
      const server = buildServer(name, set);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close().catch(() => undefined);
        server.close().catch(() => undefined);
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      logger.warn('mcp request failed', { error: String(e) });
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  // Tool calls such as ask_user or approvals can legitimately take many minutes.
  srv.requestTimeout = 0;
  srv.headersTimeout = 60_000;
  srv.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  const bound = typeof addr === 'object' && addr ? addr.port : port;
  return {
    port: bound,
    url: `http://127.0.0.1:${bound}`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}
