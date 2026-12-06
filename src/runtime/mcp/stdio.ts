// `spidyy-mcp`: a stdio MCP server you register in Claude (Claude Code, Claude Desktop). It forwards
// to the running Spidyy app's local control endpoint, so Claude can hand tasks to Spidyy and watch
// them. The endpoint address and token are read from Spidyy's data folder (owner-only file) and
// re-read on every call, so restarting Spidyy needs no re-registration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const ENDPOINT_FILE = 'mcp-endpoint.json';

function dataDirs(): string[] {
  const support = path.join(os.homedir(), 'Library', 'Application Support');
  return [process.env.SPIDYY_DATA_DIR, path.join(support, 'Spidyy'), path.join(support, 'spidyy')].filter(Boolean) as string[];
}

function readEndpoint(): { url: string; token: string } | null {
  for (const d of dataDirs()) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(d, ENDPOINT_FILE), 'utf8')) as { url: string; token: string; pid?: number };
      if (j.pid) process.kill(j.pid, 0); // throws if Spidyy is no longer running
      return j;
    } catch {
      /* next */
    }
  }
  return null;
}

const NOT_RUNNING = 'Spidyy is not running. Open the Spidyy app (npm start in the spidyy folder) and try again.';

async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const ep = readEndpoint();
  if (!ep) throw new Error(NOT_RUNNING);
  const client = new Client({ name: 'spidyy-stdio-bridge', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${ep.url}/mcp/control`), { requestInit: { headers: { Authorization: `Bearer ${ep.token}` } } });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function main() {
  const server = new Server({ name: 'spidyy', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: 'Spidyy is a local AI computer operator and active web crawler running on this Mac. Use spidyy_run_task to hand it a task (research, crawling, operating websites in a visible Chrome tab, social media work); it asks the user in its own app before consequential actions. Poll with spidyy_task_status (wait_seconds) and read results with spidyy_get_report.' });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return await withClient((c) => c.listTools());
    } catch {
      return { tools: [{ name: 'spidyy_status', description: 'Check whether the Spidyy app is running.', inputSchema: { type: 'object', properties: {} } }] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      if (req.params.name === 'spidyy_status') return { content: [{ type: 'text', text: readEndpoint() ? 'Spidyy is running.' : NOT_RUNNING }] };
      return (await withClient((c) => c.callTool({ name: req.params.name, arguments: req.params.arguments }, undefined, { timeout: 15 * 60_000 }))) as never;
    } catch (e) {
      return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}

if (require.main === module) main().catch((e) => {
  process.stderr.write(String(e) + '\n');
  process.exit(1);
});
