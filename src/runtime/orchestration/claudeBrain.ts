// "Claude (your login)" brain: instead of calling a model API with a stored key, Spidyy hands the
// task to the user's own Claude Code CLI (signed in with their Claude account). Claude reasons;
// every action goes through Spidyy's own tools, served to Claude over a per-task MCP endpoint on
// 127.0.0.1. Claude gets no built-in tools (no shell, no file edits) — only Spidyy's tools, with
// Spidyy's scope checks, approvals and audit log.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../util/log';

export const CLAUDE_BRAIN_ID = 'claude-code';

/** Locate the `claude` CLI. GUI apps get a minimal PATH, so check the usual install locations. */
export function findClaudeCli(): string | null {
  const home = os.homedir();
  const candidates = [
    process.env.SPIDYY_CLAUDE_CLI,
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    ...(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'claude')),
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Environment for the CLI: the user's Claude login, never Spidyy's stored API keys. */
function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'SPIDYY_ANTHROPIC_KEY', 'SPIDYY_OPENAI_KEY', 'SPIDYY_GEMINI_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'SPIDYY_TOKEN', 'SPIDYY_ADMIN_TOKEN']) delete env[k];
  const bin = path.join(os.homedir(), '.local', 'bin');
  env.PATH = [bin, '/opt/homebrew/bin', '/usr/local/bin', env.PATH || ''].join(path.delimiter);
  // Spidyy tools can legitimately wait a long time (approvals, questions, crawl_wait).
  env.MCP_TOOL_TIMEOUT = '3600000';
  env.MCP_TIMEOUT = '30000';
  return env;
}

export interface ClaudeStatus {
  installed: boolean;
  loggedIn: boolean;
  path: string | null;
  account?: string;
  error?: string;
}

let statusCache: { at: number; value: ClaudeStatus } | null = null;

export async function claudeStatus(fresh = false): Promise<ClaudeStatus> {
  if (!fresh && statusCache && Date.now() - statusCache.at < 30_000) return statusCache.value;
  const cli = findClaudeCli();
  let value: ClaudeStatus;
  if (!cli) value = { installed: false, loggedIn: false, path: null };
  else {
    value = await new Promise<ClaudeStatus>((resolve) => {
      execFile(cli, ['auth', 'status', '--json'], { env: cliEnv(), timeout: 15000 }, (err, stdout) => {
        try {
          const j = JSON.parse(String(stdout || '{}')) as { loggedIn?: boolean; email?: string; account?: { email?: string } };
          resolve({ installed: true, loggedIn: !!j.loggedIn, path: cli, account: j.email || j.account?.email });
        } catch {
          resolve({ installed: true, loggedIn: false, path: cli, error: err ? err.message : 'could not read auth status' });
        }
      });
    });
  }
  statusCache = { at: Date.now(), value };
  return value;
}

export interface BrainSessionOptions {
  systemPrompt: string;
  firstMessage: string;
  /** Streamable-HTTP MCP endpoint serving this task's Spidyy tools. */
  mcpUrl: string;
  mcpToken: string;
  model?: string;
  cwd: string;
  onText: (text: string) => void;
  onResult: (r: { isError: boolean; text: string; costUsd?: number; inputTokens: number; outputTokens: number }) => void;
  onExit: (code: number | null, stderr: string) => void;
}

/** One long-lived headless Claude Code session for a task. Messages are streamed in over stdin. */
export class ClaudeBrainSession {
  private child: ChildProcess | null = null;
  private stderr = '';
  private buf = '';
  closed = false;

  constructor(private cli: string, private o: BrainSessionOptions) {}

  start() {
    const mcpConfig = JSON.stringify({ mcpServers: { spidyy: { type: 'http', url: this.o.mcpUrl, headers: { Authorization: `Bearer ${this.o.mcpToken}` } } } });
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--mcp-config', mcpConfig,
      '--strict-mcp-config',
      '--tools', '',
      '--allowedTools', 'mcp__spidyy',
      '--system-prompt', this.o.systemPrompt,
      ...(this.o.model ? ['--model', this.o.model] : []),
    ];
    this.child = spawn(this.cli, args, { cwd: this.o.cwd, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout!.on('data', (d: Buffer) => this.onStdout(String(d)));
    this.child.stderr!.on('data', (d: Buffer) => (this.stderr = (this.stderr + String(d)).slice(-4000)));
    this.child.on('error', (e) => (this.stderr += `\n${e.message}`));
    this.child.on('exit', (code) => {
      this.closed = true;
      this.o.onExit(code, this.stderr.trim());
    });
    this.child.stdin!.on('error', () => undefined);
    this.send(this.o.firstMessage);
  }

  send(text: string) {
    if (this.closed || !this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  }

  /** Ends the conversation gracefully (Claude Code exits after the last result). */
  end() {
    try {
      this.child?.stdin?.end();
    } catch {
      /* ignore */
    }
  }

  kill() {
    if (this.closed) return;
    this.end();
    this.child?.kill('SIGTERM');
    setTimeout(() => !this.closed && this.child?.kill('SIGKILL'), 3000).unref();
  }

  private onStdout(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      this.handle(ev);
    }
  }

  private handle(ev: Record<string, unknown>) {
    if (ev.type === 'assistant') {
      const content = ((ev.message as { content?: unknown[] })?.content || []) as { type: string; text?: string }[];
      for (const c of content) if (c.type === 'text' && c.text?.trim()) this.o.onText(c.text.trim());
    } else if (ev.type === 'result') {
      const usage = (ev.usage || {}) as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      this.o.onResult({
        isError: !!ev.is_error,
        text: String(ev.result ?? ev.subtype ?? ''),
        costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
        inputTokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
        outputTokens: usage.output_tokens || 0,
      });
    } else if (ev.type === 'system' && ev.subtype === 'init') {
      const servers = (ev.mcp_servers || []) as { name: string; status: string }[];
      const s = servers.find((x) => x.name === 'spidyy');
      if (s && s.status !== 'connected') logger.warn('claude brain: spidyy MCP not connected', { status: s.status });
    }
  }
}

/** One-shot connectivity check: asks Claude for a single word with no tools. */
export function pingClaude(cli: string, model?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cli, ['-p', 'Reply with the single word: ready', '--tools', '', '--strict-mcp-config', '--output-format', 'json', ...(model ? ['--model', model] : [])], { env: cliEnv(), timeout: 90_000, cwd: os.tmpdir() }, (err, stdout, stderr) => {
      try {
        const j = JSON.parse(String(stdout)) as { result?: string; is_error?: boolean };
        if (j.is_error) return reject(new Error(`Claude: ${j.result || 'error'}`));
        return resolve(String(j.result || '').trim());
      } catch {
        reject(new Error(`Claude did not answer: ${(String(stderr) || err?.message || 'no output').slice(0, 300)}`));
      }
    });
  });
}
