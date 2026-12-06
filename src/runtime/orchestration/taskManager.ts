// Task manager: creates tasks, schedules runners (one computer-operating task at a time so
// browser/desktop interactions never conflict), routes user commands and builds snapshots.
import path from 'node:path';
import fs from 'node:fs';
import type { Command, TaskSnapshot } from '../../shared/protocol';
import type { AppSettings, Task } from '../../shared/types';
import { TERMINAL_STATUSES } from '../../shared/types';
import type { Store } from '../storage/db';
import type { EventBus } from '../events/bus';
import { BrowserOperator } from '../computer/browser/browserOperator';
import type { ComputerAdapter } from '../computer/desktop/computerAdapter';
import { MacOSAdapter } from '../computer/desktop/macosAdapter';
import { UnsupportedAdapter } from '../computer/desktop/unsupportedAdapter';
import { Mutex } from '../util/async';
import { newId } from '../util/ids';
import { TaskRunner } from './taskRunner';
import type { ModelProvider } from '../intelligence/providers/provider';
import { AnthropicProvider } from '../intelligence/providers/anthropic';
import { OpenAIProvider } from '../intelligence/providers/openai';
import { GeminiProvider } from '../intelligence/providers/gemini';
import { CAPABILITIES } from '../capabilities';
import { logger } from '../util/log';
import type { KnowledgeService } from '../knowledge/service';
import { LOCAL_WORKSPACE_ID } from '../knowledge/service';
import { handleKnowledgeCommand } from '../knowledge/desktopBridge';
import { looksLikeSocialTask } from '../intelligence/prompts/socialMedia';
import { claudeStatus, pingClaude, type ClaudeStatus } from './claudeBrain';
import type { McpToolset } from '../mcp/httpServer';

export interface Secrets {
  anthropic?: string;
  openai?: string;
  gemini?: string;
}

export class TaskManager {
  readonly browser: BrowserOperator;
  readonly desktop: ComputerAdapter;
  private desktopLock = new Mutex();
  private runners = new Map<string, TaskRunner>();
  private active: string | null = null;
  private lastFrameAt = 0;

  knowledge: KnowledgeService | null = null;
  knowledgeApi: { port: number } | null = null;

  constructor(private store: Store, private bus: EventBus, private dataDir: string, private secrets: Secrets, helperPath: string) {
    this.browser = new BrowserOperator(path.join(dataDir, 'browser-profile'), path.join(dataDir, 'downloads'), { mode: () => (process.env.SPIDYY_FORCE_BROWSER_MODE as 'spidyy' | 'everyday' | undefined) || this.store.getSettings().browserMode /* dev override */ });
    this.desktop = process.platform === 'darwin' ? new MacOSAdapter(helperPath) : new UnsupportedAdapter();
    this.browser.onFrame((f) => {
      if (!this.active) return;
      const now = Date.now();
      if (now - this.lastFrameAt < 200) return; // ≤5 fps to the UI
      this.lastFrameAt = now;
      this.bus.publish({ type: 'frame', frame: { taskId: this.active, source: 'browser', mime: 'image/jpeg', data: f.data, url: f.url, title: f.title, width: f.width, height: f.height, at: now } });
    });
    // Tasks that were mid-flight when the runtime stopped are marked as interrupted (retryable).
    for (const t of store.listTasks(500)) {
      if (!TERMINAL_STATUSES.includes(t.status)) {
        t.status = 'failed';
        t.error = 'Interrupted: Spidyy was closed while this task was running. Use Retry to continue.';
        store.saveTask(t);
      }
    }
  }

  setSecrets(s: Secrets) {
    this.secrets = { ...this.secrets, ...s };
    this.knowledge?.setProvider(this.makeProvider(this.store.getSettings()));
  }

  /** Base URL of the runtime's MCP host (set by server.ts once it is listening). */
  mcpBase: string | null = null;
  claude: ClaudeStatus | null = null;

  providerStatus() {
    return { anthropic: !!this.secrets.anthropic, openai: !!this.secrets.openai, gemini: !!this.secrets.gemini, claudeCode: !!this.claude?.loggedIn };
  }

  /** Re-checks the Claude Code CLI (installed / signed in) and tells the UI. */
  async refreshClaude(): Promise<ClaudeStatus> {
    this.claude = await claudeStatus(true);
    this.bus.publish({ type: 'settings', settings: this.store.getSettings(), providers: this.providerStatus() });
    return this.claude;
  }

  /** The running task's tools, for the Claude brain session holding that task's token. */
  taskToolset(taskId: string, token: string): McpToolset | null {
    return this.runners.get(taskId)?.brainToolset(token) ?? null;
  }

  makeProvider(settings: AppSettings): ModelProvider | null {
    const p = settings.provider;
    if (p.active === 'anthropic' && this.secrets.anthropic) return new AnthropicProvider(this.secrets.anthropic, p.anthropicModel, p.effort);
    if (p.active === 'gemini' && this.secrets.gemini) return new GeminiProvider(this.secrets.gemini, p.geminiModel);
    if (p.active === 'openai' && this.secrets.openai) return new OpenAIProvider(this.secrets.openai, p.openaiModel, p.effort);
    return null;
  }

  createTask(cmd: Extract<Command, { type: 'task.create' }>): Task {
    const settings = this.store.getSettings();
    const readDirs = [...new Set([...cmd.readDirs, ...cmd.writeDirs])].filter((d) => fs.existsSync(d));
    const task: Task = {
      id: newId('task'),
      prompt: cmd.prompt.trim(),
      status: 'created',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      scope: {
        readDirs,
        writeDirs: cmd.writeDirs.filter((d) => fs.existsSync(d)),
        allowedDomains: cmd.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean),
        allowDesktop: cmd.allowDesktop,
        mode: cmd.mode === 'auto' ? (looksLikeSocialTask(cmd.prompt) ? 'social' : 'general') : cmd.mode,
        limits: { ...settings.defaultLimits, ...(cmd.limits || {}) },
        ...(cmd.siteSearch ? { siteSearch: cmd.siteSearch } : {}),
      },
      plan: null,
      provider: null,
      model: null,
      summary: null,
      reportPath: null,
      error: null,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
    this.store.saveTask(task);
    this.store.audit(task.id, 'user', 'create', { prompt: task.prompt, scope: task.scope });
    this.bus.publish({ type: 'task.updated', task });
    this.schedule(task);
    return task;
  }

  private schedule(task: Task) {
    if (this.active) {
      task.status = 'ready';
      this.store.saveTask(task);
      this.bus.publish({ type: 'task.updated', task });
      return;
    }
    this.start(task);
  }

  private start(task: Task, followUp?: string): TaskRunner {
    const runner = new TaskRunner(task, {
      store: this.store,
      bus: this.bus,
      browser: this.browser,
      desktop: this.desktop,
      desktopLock: this.desktopLock,
      provider: this.makeProvider(this.store.getSettings()),
      brain: this.store.getSettings().provider.active === 'claude-code' ? { cli: this.claude?.path || '', model: this.store.getSettings().provider.claudeCodeModel || undefined, mcpBase: this.mcpBase || '' } : null,
      settings: this.store.getSettings(),
      dataDir: this.dataDir,
      onCapture: (taskId, c) => this.captureToKnowledge(taskId, c),
    });
    if (followUp) runner.followUp = followUp;
    this.runners.set(task.id, runner);
    this.active = task.id;
    runner
      .run()
      .catch((e) => logger.error('runner crashed', { error: String(e) }))
      .finally(() => {
        if (this.active === task.id) this.active = null;
        const next = this.store.listTasks(200).reverse().find((t) => t.status === 'ready');
        if (next) this.start(next);
      });
    return runner;
  }

  /** Continues a finished task with a new instruction from the chat (same graph, history and browser). */
  private followUp(task: Task, text: string): boolean {
    if (this.active) throw new Error('Spidyy is busy with another task — wait for it to finish or stop it.');
    this.runners.delete(task.id);
    task.summary = null;
    task.error = null;
    this.store.audit(task.id, 'user', 'follow-up', { text });
    const runner = this.start(task, text);
    runner.activity('user', text);
    return true;
  }

  /**
   * Saves an explored page into the local Market Knowledge Base (Storage A + processing).
   * Skipped when disabled, and for tab pages in "everyday Chrome" mode, where the user's signed-in
   * pages could contain private data.
   */
  private captureToKnowledge(taskId: string, c: import('../crawler/engine').CrawlCapture) {
    const kb = this.knowledge;
    const settings = this.store.getSettings();
    if (!kb || !settings.knowledgeCapture) return;
    if (c.via === 'tab' && this.browser.mode === 'everyday') return;
    kb.pipeline
      .ingest(LOCAL_WORKSPACE_ID, { url: c.url, html: c.html, text: c.html ? undefined : c.text, title: c.title, method: c.via === 'tab' ? 'spidyy_tab' : 'spidyy_fetch', idempotencyKey: `${taskId}:${c.nodeId}:${c.via}` })
      .catch((e) => logger.warn('knowledge capture failed', { url: c.url, error: String(e) }));
  }

  runner(taskId: string): TaskRunner | undefined {
    return this.runners.get(taskId);
  }

  snapshot(taskId: string): TaskSnapshot | null {
    const task = this.store.getTask(taskId);
    if (!task) return null;
    const runner = this.runners.get(taskId);
    const reportFile = path.join(this.dataDir, 'tasks', taskId, 'report.md');
    return {
      task,
      nodes: this.store.listNodes(taskId),
      edges: this.store.listEdges(taskId),
      evidence: this.store.listEvidence(taskId),
      activity: this.store.listActivity(taskId),
      confirmations: this.store.listConfirmations(taskId),
      report: runner?.getReport() ?? (fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf8') : null),
    };
  }

  async handle(cmd: Command): Promise<unknown> {
    const need = (id: string) => {
      const r = this.runners.get(id);
      if (!r) throw new Error('Task is not running');
      return r;
    };
    switch (cmd.type) {
      case 'task.create':
        return this.createTask(cmd);
      case 'task.list':
        return this.store.listTasks();
      case 'task.get':
        return this.snapshot(cmd.taskId);
      case 'task.pause':
        need(cmd.taskId).pause();
        return true;
      case 'task.resume':
        need(cmd.taskId).resume();
        return true;
      case 'task.stop': {
        const r = this.runners.get(cmd.taskId);
        if (r) await r.stop();
        else {
          const t = this.store.getTask(cmd.taskId);
          if (t && !TERMINAL_STATUSES.includes(t.status)) {
            t.status = 'cancelled';
            this.store.saveTask(t);
            this.bus.publish({ type: 'task.updated', task: t });
          }
        }
        return true;
      }
      case 'task.retry': {
        const t = this.store.getTask(cmd.taskId);
        if (!t) throw new Error('unknown task');
        if (!TERMINAL_STATUSES.includes(t.status)) throw new Error('Task is still active');
        t.error = null;
        t.summary = null;
        this.runners.delete(t.id);
        this.store.audit(t.id, 'user', 'retry');
        this.schedule(t);
        return true;
      }
      case 'task.takeover':
        need(cmd.taskId).takeover();
        return true;
      case 'task.release':
        need(cmd.taskId).release(cmd.note);
        return true;
      case 'task.message': {
        const r = this.runners.get(cmd.taskId);
        const t = this.store.getTask(cmd.taskId);
        if (!t) throw new Error('unknown task');
        if (r && !TERMINAL_STATUSES.includes(t.status)) {
          r.userMessage(cmd.text);
          return true;
        }
        return this.followUp(t, cmd.text);
      }
      case 'task.grant':
        need(cmd.taskId).grant(cmd.readDirs.filter((d) => fs.existsSync(d)), cmd.writeDirs.filter((d) => fs.existsSync(d)), cmd.allowDesktop);
        return true;
      case 'task.delete': {
        const r = this.runners.get(cmd.taskId);
        if (r) await r.stop();
        this.runners.delete(cmd.taskId);
        this.store.deleteTask(cmd.taskId);
        fs.rmSync(path.join(this.dataDir, 'tasks', cmd.taskId), { recursive: true, force: true });
        this.bus.publish({ type: 'task.deleted', taskId: cmd.taskId });
        return true;
      }
      case 'confirm.resolve': {
        for (const r of this.runners.values()) if (r.resolveConfirmation(cmd.confirmationId, cmd.approved, cmd.note)) return true;
        throw new Error('Confirmation is no longer pending');
      }
      case 'browser.userClick': {
        const r = need(cmd.taskId);
        if (r.task.status !== 'paused') throw new Error('Take control first to interact with the browser');
        await this.browser.userClick(cmd.x, cmd.y);
        return true;
      }
      case 'settings.get':
        return this.store.getSettings();
      case 'settings.update': {
        const cur = this.store.getSettings();
        const s = cmd.settings;
        const next: AppSettings = {
          ...cur,
          ...(s.authorizedDirs ? { authorizedDirs: s.authorizedDirs } : {}),
          ...(s.requireConfirmation !== undefined ? { requireConfirmation: s.requireConfirmation } : {}),
          ...(s.browserMode ? { browserMode: s.browserMode } : {}),
          provider: { ...cur.provider, ...(s.provider || {}) },
          defaultLimits: { ...cur.defaultLimits, ...(s.defaultLimits || {}) },
        };
        if (next.browserMode !== cur.browserMode && this.active) throw new Error('Stop the running task before switching browsers.');
        this.store.saveSettings(next);
        this.knowledge?.setProvider(this.makeProvider(next));
        if (next.browserMode !== cur.browserMode) await this.browser.reset();
        this.store.audit(null, 'user', 'settings.update', { ...s });
        this.bus.publish({ type: 'settings', settings: next, providers: this.providerStatus() });
        return next;
      }
      case 'provider.test': {
        if (this.store.getSettings().provider.active === 'claude-code') {
          const st = await this.refreshClaude();
          if (!st.installed) throw new Error('Claude Code is not installed. Install it from https://claude.com/claude-code, then try again.');
          if (!st.loggedIn) throw new Error('Claude Code is installed but not signed in. Open Terminal, run "claude", type /login and sign in, then test again.');
          const reply = await pingClaude(st.path!, this.store.getSettings().provider.claudeCodeModel || undefined);
          return { ok: true, model: `Claude (your login${st.account ? `: ${st.account}` : ''})`, reply: reply.slice(0, 100) };
        }
        const provider = this.makeProvider(this.store.getSettings());
        if (!provider) throw new Error('No provider configured: add an API key for the active provider.');
        const res = await provider.chat({ system: 'Reply with the single word: ready', messages: [{ role: 'user', parts: [{ type: 'text', text: 'ping' }] }], tools: [], maxTokens: 2000 });
        const text = res.message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
        return { ok: true, model: res.model, reply: text.slice(0, 100) };
      }
      case 'provider.models': {
        const s = this.store.getSettings();
        if (s.provider.active === 'gemini' && this.secrets.gemini) return new GeminiProvider(this.secrets.gemini, s.provider.geminiModel).listModels();
        throw new Error('Model listing is available for Gemini only');
      }
      case 'browser.connect': {
        // Opens (or re-uses) the browser in the selected mode and reports where Spidyy is working.
        await this.browser.ensure();
        await this.browser.navigate('https://www.google.com/');
        return { mode: this.browser.mode, url: await this.browser.currentUrl() };
      }
      case 'system.permissions': {
        const p = await this.desktop.permissions();
        return { platform: process.platform, ...p };
      }
      case 'system.requestPermissions': {
        const p = await this.desktop.requestPermissions();
        return { platform: process.platform, ...p };
      }
      case 'knowledge':
        if (!this.knowledge) throw new Error('The market knowledge engine is not running.');
        return handleKnowledgeCommand(this.knowledge, cmd.action, cmd.args, { apiPort: this.knowledgeApi?.port ?? null });
      case 'capabilities.get':
        return CAPABILITIES;
      case 'hello':
        return { providers: this.providerStatus() };
    }
  }

  async shutdown() {
    for (const r of this.runners.values()) await r.stop().catch(() => undefined);
    await this.browser.close();
  }
}
