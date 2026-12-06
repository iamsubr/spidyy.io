#!/usr/bin/env node
// Test double for the Claude Code CLI (`claude -p --input-format stream-json ...`). It speaks the
// same stream-json protocol and drives Spidyy's real per-task MCP endpoint, like Claude would.
// Not a model: the steps are scripted.
const path = require('node:path');
const fs = require('node:fs');
const root = process.env.FAKE_CLAUDE_ROOT;
const { Client } = require(path.join(root, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js'));
const { StreamableHTTPClientTransport } = require(path.join(root, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/streamableHttp.js'));

const args = process.argv.slice(2);
const arg = (n) => args[args.indexOf(n) + 1];
if (process.env.FAKE_CLAUDE_ARGS) fs.writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const cfg = JSON.parse(arg('--mcp-config')).mcpServers.spidyy;
const target = process.env.FAKE_CLAUDE_FILE;

let started = false;
let buf = '';
process.stdin.on('data', async (d) => {
  buf += d;
  if (started || !buf.includes('\n')) return;
  started = true;
  const first = JSON.parse(buf.split('\n')[0]);
  out({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'spidyy', status: 'connected' }] });
  const client = new Client({ name: 'fake-claude', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers } }));
  const { tools } = await client.listTools();
  out({ type: 'assistant', message: { content: [{ type: 'text', text: `I have ${tools.length} Spidyy tools. Reading the file first.` }] } });
  const read = await client.callTool({ name: 'fs_read', arguments: { path: target } });
  const text = read.content.map((c) => c.text || '').join('');
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Verifying and finishing.' }] } });
  const fin = await client.callTool({ name: 'finish', arguments: { summary: `Read the file (${text.includes('hello from spidyy') ? 'content seen' : 'content missing'}); objective: ${first.message.content[0].text.includes('User objective') ? 'received' : 'missing'}`, verifications: [{ criterion: 'file exists', check: { type: 'file_exists', path: target } }] } });
  await client.close();
  out({ type: 'result', subtype: 'success', is_error: false, result: fin.content.map((c) => c.text || '').join(''), usage: { input_tokens: 120, output_tokens: 30 }, total_cost_usd: 0 });
});
process.stdin.on('end', () => process.exit(0));
