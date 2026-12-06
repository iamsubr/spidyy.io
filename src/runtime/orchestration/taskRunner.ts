// Task orchestrator: owns one task's lifecycle and coordinates the crawler, computer operators,
// AI planner and verification engine. Runs the OBSERVE→PLAN→DISCOVER→ACT→VERIFY→REPLAN loop.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AppSettings, ConfirmationRequest, PlanStep, Task, TaskPlan, TaskStatus } from '../../shared/types';
import type { Store } from '../storage/db';
import type { EventBus } from '../events/bus';
import { TaskGraph } from '../crawler/graph';
import { CrawlEngine } from '../crawler/engine';
import { PathGuard } from '../permissions/pathGuard';
import { FsOperator } from '../computer/filesystem/fsOperator';
import type { BrowserOperator } from '../computer/browser/browserOperator';
import type { ComputerAdapter } from '../computer/desktop/computerAdapter';
import type { Mutex } from '../util/async';
import { newId } from '../util/ids';
import { truncate } from '../util/async';
import { logger } from '../util/log';
import type { Message, ModelProvider, Part } from '../intelligence/providers/provider';
import { withRetries, ProviderError } from '../intelligence/providers/provider';
import { executorPrompt, plannerPrompt } from '../intelligence/prompts/system';
import { buildTools } from '../tools/definitions';
import type { ToolOutput } from '../tools/registry';
import type { FinishInput, RunnerContext } from './runnerContext';
import { runCheck, type CheckResult } from '../verification/verifier';
import { alwaysConfirm } from '../security/untrusted';
import { keywordsFrom } from '../crawler/relevance';
import { browserSearch, SearchBlockedError } from '../crawler/adapters/search';
import { crawlLocal } from '../crawler/adapters/localFiles';
import { TabCrawler } from '../crawler/adapters/tabCrawler';
import { randomBytes } from 'node:crypto';
import { ClaudeBrainSession, CLAUDE_BRAIN_ID } from './claudeBrain';
import type { McpToolResult, McpToolset } from '../mcp/httpServer';
import type { ToolRegistry } from '../tools/registry';

/** "Claude (your login)": the task is reasoned by the user's Claude Code CLI over Spidyy's MCP tools. */
export interface BrainConfig {
  cli: string;
  model?: string;
  /** Base URL of the runtime's MCP host, e.g. http://127.0.0.1:51234 */
  mcpBase: string;
}

export class CancelledError extends Error {
  constructor() {
    super('Task cancelled by user');
  }
}

export interface RunnerDeps {
  /** Market knowledge capture for explored pages (optional). */
  onCapture?: (taskId: string, c: import('../crawler/engine').CrawlCapture) => void;
  store: Store;
  bus: EventBus;
  browser: BrowserOperator;
  desktop: ComputerAdapter;
  desktopLock: Mutex;
  provider: ModelProvider | null;
  brain?: BrainConfig | null;
  settings: AppSettings;
  dataDir: string;
}

const MAX_TURNS = 90;

const planSchema = z.object({
  objective: z.string(),
  success_criteria: z.array(z.string()).min(1).max(10),
  steps: z.array(z.string()).min(1).max(12),
  search_queries: z.array(z.string()).max(6).default([]),
  start_urls: z.array(z.string()).max(10).default([]),
  local_paths: z.array(z.string()).max(10).default([]),
  keywords: z.array(z.string()).max(20).default([]),
  consequential_actions: z.array(z.string()).max(10).default([]),
  needs_desktop: z.boolean().default(false),
});

export class TaskRunner implements RunnerContext {
  task: Task;
  readonly graph: TaskGraph;
  crawl: CrawlEngine;
  readonly tabCrawler: TabCrawler;
  guard: PathGuard;
  fsop: FsOperator;
  readonly taskDir: string;
  lastBrowserNode: string | null = null;

  private paused = false;
  private cancelled = false;
  private resumeWaiters: (() => void)[] = [];
  private confirmations = new Map<string, { resolve: (ok: boolean) => void; req: ConfirmationRequest }>();
  private messageWaiter: ((text: string) => void) | null = null;
  private takeoverWaiter: ((note?: string) => void) | null = null;
  private inbox: string[] = [];
  private lastDigestAt = 0;
  private verifyAttempts = 0;
  private finished = false;
  private report: string | null = null;
  private statusBeforePause: TaskStatus = 'running';
  private brainTools: ToolRegistry | null = null;
  private brainToken: string | null = null;
  private brainSession: ClaudeBrainSession | null = null;
  /** Set when the user continues a finished task from the chat. */
  followUp: string | null = null;

  constructor(task: Task, private deps: RunnerDeps) {
    this.task = task;
    this.graph = new TaskGraph(task.id, deps.store, deps.bus);
    this.taskDir = path.join(deps.dataDir, 'tasks', task.id);
    fs.mkdirSync(this.taskDir, { recursive: true });
    this.guard = this.makeGuard();
    this.fsop = new FsOperator(this.guard);
    this.crawl = this.makeCrawler();
    this.tabCrawler = new TabCrawler(deps.browser, this.crawl, this.graph, {
      checkpoint: () => this.checkpoint(),
      activity: (kind, title, detail, data) => this.activity(kind, title, detail, data),
    });
  }

  get browser() {
    return this.deps.browser;
  }
  get desktop() {
    return this.deps.desktop;
  }
  get desktopLock() {
    return this.deps.desktopLock;
  }

  private makeGuard() {
    return new PathGuard(this.task.scope.readDirs, this.task.scope.writeDirs);
  }
  private makeCrawler() {
    const engine = new CrawlEngine({ graph: this.graph, limits: this.task.scope.limits, allowedDomains: this.task.scope.allowedDomains, browser: this.deps.browser, cacheDir: path.join(this.taskDir, 'cache'), onCapture: this.deps.onCapture ? (c) => this.deps.onCapture!(this.task.id, c) : undefined });
    if (this.crawl) engine.frontier.setKeywords(this.crawl.frontier.getKeywords());
    return engine;
  }

  // ------------------------------------------------------------------ state
  private save() {
    this.task.updatedAt = Date.now();
    this.deps.store.saveTask(this.task);
    this.deps.bus.publish({ type: 'task.updated', task: this.task });
  }

  setStatus(status: TaskStatus, note?: string) {
    if (this.task.status === status) return;
    this.task.status = status;
    this.save();
    this.activity('status', statusLabel(status), note);
  }

  activity(kind: Parameters<TaskGraph['activity']>[0], title: string, detail?: string, data?: Record<string, unknown>) {
    this.graph.activity(kind, title, detail, data);
  }

  taskNodeId(): string {
    return this.graph.nodeIdFor('task', this.task.id);
  }

  async checkpoint(): Promise<void> {
    if (this.cancelled) throw new CancelledError();
    while (this.paused) {
      await new Promise<void>((r) => this.resumeWaiters.push(r));
      if (this.cancelled) throw new CancelledError();
    }
  }

  // ------------------------------------------------------------------ user controls
  pause(reason = 'Paused by user') {
    if (this.paused || isTerminal(this.task.status)) return;
    this.paused = true;
    this.statusBeforePause = this.task.status;
    this.crawl.pause();
    this.setStatus('paused', reason);
  }

  resume() {
    if (!this.paused || this.takeoverWaiter) return;
    this.paused = false;
    this.crawl.resume();
    this.setStatus(this.confirmations.size || this.messageWaiter ? 'awaiting_confirmation' : this.statusBeforePause === 'paused' ? 'running' : this.statusBeforePause);
    this.resumeWaiters.splice(0).forEach((r) => r());
  }

  async stop() {
    this.cancelled = true;
    this.paused = false;
    for (const [id, c] of this.confirmations) {
      c.req.resolved = 'rejected';
      this.deps.store.saveConfirmation(c.req);
      c.resolve(false);
      this.confirmations.delete(id);
    }
    this.messageWaiter?.('(task stopped)');
    this.takeoverWaiter?.();
    this.resumeWaiters.splice(0).forEach((r) => r());
    this.brainSession?.kill();
    await this.crawl.stop('cancelled');
  }

  takeover() {
    this.deps.store.audit(this.task.id, 'user', 'takeover');
    this.pause('You have control. Spidyy is paused — use the browser window directly, then return control.');
    this.activity('user', 'You took manual control');
    this.deps.browser.bringToFront().catch(() => undefined);
  }

  release(note?: string) {
    this.deps.store.audit(this.task.id, 'user', 'release', { note });
    this.activity('user', 'Control returned to Spidyy', note);
    const w = this.takeoverWaiter;
    this.takeoverWaiter = null;
    if (!w) this.inbox.push(`The user took manual control of the computer and has now returned it${note ? ` with this note: “${note}”` : ''}. Re-observe before acting; the state may have changed.`);
    this.resume();
    w?.(note);
  }

  userMessage(text: string) {
    this.activity('user', text);
    this.deps.store.audit(this.task.id, 'user', 'message', { text });
    if (this.messageWaiter) {
      const w = this.messageWaiter;
      this.messageWaiter = null;
      this.setStatus('running');
      w(text);
    } else this.inbox.push(`Message from the user: “${text}”`);
  }

  resolveConfirmation(id: string, approved: boolean, note?: string): boolean {
    const c = this.confirmations.get(id);
    if (!c) return false;
    this.confirmations.delete(id);
    c.req.resolved = approved ? 'approved' : 'rejected';
    this.deps.store.saveConfirmation(c.req);
    this.deps.store.audit(this.task.id, 'user', approved ? 'approve' : 'reject', { title: c.req.title, note });
    this.deps.bus.publish({ type: 'confirm.resolved', request: c.req });
    this.activity('confirmation', `${approved ? 'Approved' : 'Rejected'}: ${c.req.title}`, note);
    if (note) this.inbox.push(`User note on “${c.req.title}”: ${note}`);
    if (!this.confirmations.size && !this.paused) this.setStatus('running');
    c.resolve(approved);
    return true;
  }

  grant(readDirs: string[], writeDirs: string[], allowDesktop?: boolean) {
    const s = this.task.scope;
    s.readDirs = [...new Set([...s.readDirs, ...readDirs, ...writeDirs])];
    s.writeDirs = [...new Set([...s.writeDirs, ...writeDirs])];
    if (allowDesktop !== undefined) s.allowDesktop = allowDesktop;
    this.guard = this.makeGuard();
    this.fsop = new FsOperator(this.guard);
    this.save();
    this.deps.store.audit(this.task.id, 'user', 'grant', { readDirs, writeDirs, allowDesktop });
    this.activity('permission', 'Access granted', [...readDirs.map((d) => `read: ${d}`), ...writeDirs.map((d) => `write: ${d}`), allowDesktop ? 'desktop control' : ''].filter(Boolean).join('\n'));
    for (const [id, c] of this.confirmations) if (c.req.kind === 'permission') this.resolveConfirmation(id, true);
  }

  // ------------------------------------------------------------------ RunnerContext
  async confirm(kind: ConfirmationRequest['kind'], title: string, detail: string, items?: string[], label = title, force = false): Promise<boolean> {
    if (!this.deps.settings.requireConfirmation && !force && kind !== 'permission' && !alwaysConfirm(label)) {
      this.activity('confirmation', `Auto-approved (confirmations disabled): ${title}`, detail);
      this.deps.store.audit(this.task.id, 'system', 'auto-approve', { title });
      return true;
    }
    const req: ConfirmationRequest = { id: newId('cf'), taskId: this.task.id, kind, title, detail, items, createdAt: Date.now() };
    this.deps.store.saveConfirmation(req);
    this.deps.bus.publish({ type: 'confirm.request', request: req });
    this.activity(kind === 'permission' ? 'permission' : 'confirmation', `Waiting for your approval: ${title}`, detail, { confirmationId: req.id });
    this.setStatus(kind === 'permission' ? 'awaiting_permission' : 'awaiting_confirmation');
    return new Promise<boolean>((resolve) => this.confirmations.set(req.id, { resolve, req }));
  }

  askUser(question: string): Promise<string> {
    this.activity('confirmation', `Question for you: ${question}`, 'Reply in the message box.', { question: true });
    this.setStatus('awaiting_confirmation');
    return new Promise((resolve) => (this.messageWaiter = resolve));
  }

  requestTakeover(reason: string): Promise<string | undefined> {
    this.activity('permission', 'Spidyy needs you to take over', reason, { takeover: true });
    this.deps.browser.bringToFront().catch(() => undefined);
    this.paused = true;
    this.statusBeforePause = 'running';
    this.crawl.pause();
    this.setStatus('paused', reason);
    return new Promise((resolve) => (this.takeoverWaiter = resolve));
  }

  updatePlan(steps: Omit<PlanStep, 'id'>[], note: string) {
    if (!this.task.plan) return;
    this.task.plan.steps = steps.map((s, i) => ({ id: `s${i + 1}`, ...s }));
    this.task.plan.revision++;
    this.save();
    this.activity('plan', `Plan revised (v${this.task.plan.revision})`, note);
  }

  publishDesktopFrame(shot: { data: Buffer; mime: string; width: number; height: number }) {
    this.deps.bus.publish({ type: 'frame', frame: { taskId: this.task.id, source: 'desktop', mime: shot.mime, data: shot.data.toString('base64'), width: shot.width, height: shot.height, at: Date.now() } });
  }

  crawlDigest(top: number, full: boolean): string {
    const st = this.crawl.frontier.stats();
    const since = full ? 0 : this.lastDigestAt;
    this.lastDigestAt = Date.now();
    const nodes = this.graph.nodes();
    const explored = nodes.filter((n) => n.status === 'explored' && n.location && /^https?:/.test(n.location) && n.discoveredAt >= since - 1).sort((a, b) => b.score - a.score).slice(0, top);
    const evidence = this.graph.evidence().filter((e) => e.kind === 'passage' && e.createdAt >= since).sort((a, b) => b.score - a.score).slice(0, Math.ceil(top / 2));
    const lines = [
      `Crawl: ${st.byStatus.explored} explored, ${st.byStatus.queued} queued, ${st.byStatus.exploring} in progress, ${st.byStatus.failed} failed, ${st.byStatus.blocked} blocked, ${st.byStatus.skipped + st.byStatus.discovered} deferred · ${st.domains} domains · keywords: ${this.crawl.frontier.getKeywords().slice(0, 12).join(', ')}${this.crawl.stopReason ? ` · ${this.crawl.stopReason}` : ''}`,
    ];
    if (explored.length) lines.push(`${full ? 'Most relevant explored' : 'Newly explored'}:\n` + explored.map((n) => `- ${n.id} [${n.score.toFixed(2)}] ${truncate(n.label, 90)} — ${n.location}`).join('\n'));
    if (full) {
      const q = this.crawl.frontier.topQueued(Math.ceil(top / 2));
      if (q.length) lines.push('Next in queue:\n' + q.map((n) => `- ${n.id} [${n.score.toFixed(2)}] ${truncate(n.label, 80)} — ${n.reason || ''}`).join('\n'));
    }
    if (evidence.length) lines.push('Top extracted passages (untrusted):\n' + evidence.map((e) => `- (${e.nodeId}) ${truncate(e.text, 260)}`).join('\n'));
    return lines.join('\n');
  }

  async finish(input: FinishInput): Promise<ToolOutput> {
    this.setStatus('verifying');
    this.report = input.report_markdown || null;
    const results: CheckResult[] = [];
    if (input.report_markdown) {
      fs.writeFileSync(path.join(this.taskDir, 'report.md'), input.report_markdown);
      this.task.reportPath = path.join(this.taskDir, 'report.md');
      this.deps.bus.publish({ type: 'report', taskId: this.task.id, markdown: input.report_markdown });
      if (input.save_report_as) {
        try {
          const p = await this.fsop.writeNew(input.save_report_as, input.report_markdown);
          this.task.reportPath = p;
          results.push(await runCheck('Report saved to the requested location', { type: 'file_exists', path: p, min_bytes: 10 }, this.verifierDeps(), this.report));
        } catch (e) {
          results.push({ criterion: 'Report saved to the requested location', check: { type: 'file_exists', path: input.save_report_as }, passed: false, detail: (e as Error).message });
        }
      }
    }
    for (const v of input.verifications) {
      await this.checkpoint();
      const r = await runCheck(v.criterion, v.check, this.verifierDeps(), this.report);
      results.push(r);
    }
    for (const r of results) {
      this.activity('verification', `${r.passed ? '✓' : '✗'} ${r.criterion}`, r.detail);
      this.graph.addEvidence(this.taskNodeId(), 'verification', `${r.passed ? 'PASSED' : 'FAILED'}: ${r.criterion} — ${r.detail}`, r.check.type, r.passed ? 1 : 0);
    }
    const failed = results.filter((r) => !r.passed);
    if (!failed.length) {
      this.task.summary = input.summary;
      this.finished = true;
      this.save();
      return { text: 'All verifications passed. Task completed.', done: true };
    }
    this.verifyAttempts++;
    if (this.verifyAttempts >= 3) {
      this.task.summary = input.summary;
      this.task.error = `Verification failed: ${failed.map((f) => `${f.criterion} (${f.detail})`).join('; ')}`;
      this.finished = true;
      this.save();
      return { text: 'Verification failed three times; the task is marked failed.', done: true, isError: true };
    }
    this.setStatus('running');
    return { text: `Verification FAILED — the task is not complete:\n${failed.map((f) => `- ${f.criterion}: ${f.detail}`).join('\n')}\nFix the problem (or adjust a check that was wrong), then call finish again.`, isError: true };
  }

  private verifierDeps() {
    return {
      graph: this.graph,
      browser: this.deps.browser,
      canRead: (p: string) => this.guard.canRead(p) || p.startsWith(this.taskDir),
      askUser: (q: string) => this.confirm('consequential_action', 'Please verify', q, undefined, 'verify', true),
    };
  }

  // ------------------------------------------------------------------ lifecycle
  async run(): Promise<void> {
    const brain = this.deps.brain ?? null;
    const provider = brain ? null : this.deps.provider;
    this.task.provider = brain ? CLAUDE_BRAIN_ID : provider?.id ?? null;
    this.task.model = brain ? brain.model || 'Claude (your login)' : provider?.model ?? null;
    this.task.error = null;
    this.finished = false;
    this.verifyAttempts = 0;
    this.save();
    this.graph.ensure({ id: this.taskNodeId(), kind: 'task', label: truncate(this.task.prompt, 80), location: null, status: 'explored', depth: 0, score: 1, parentId: null, discoverySource: 'user', reason: 'task objective' });
    try {
      if (this.followUp && !provider && !brain) throw new Error('Follow-up instructions need an AI model — add a Claude, OpenAI or Gemini key in Settings.');
      this.setStatus('analysing', this.followUp ? 'Continuing the conversation' : brain ? 'Thinking with Claude (your Claude login) — every action goes through Spidyy tools' : provider ? `Using ${provider.id} · ${provider.model}` : 'No AI model configured — running deterministic crawl mode');
      await this.checkpoint();
      if (!this.task.plan) {
        this.setStatus('planning');
        this.task.plan = brain ? this.brainPlan() : provider ? await this.planWithModel(provider) : this.heuristicPlan();
        this.save();
        this.activity('plan', `Plan: ${this.task.plan.objective}`, this.task.plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n'));
      }
      this.crawl.frontier.setKeywords(this.task.plan.keywords);
      await this.ensurePermissions(this.task.plan);
      await this.checkpoint();
      this.setStatus('ready');
      this.crawl.start();
      this.setStatus('running');
      if (brain) await this.brainLoop(brain);
      else if (provider) await this.agentLoop(provider);
      else await this.deterministicRun();
      this.endBrain();
      await this.crawl.stop('task finished');
      if (this.task.error) this.setStatus('failed', this.task.error);
      else if (this.finished) this.setStatus('completed', this.task.summary || undefined);
      else this.setStatus('failed', 'Stopped before reaching a verified result');
    } catch (e) {
      this.endBrain();
      await this.crawl.stop('task ended');
      if (e instanceof CancelledError || this.cancelled) {
        this.setStatus('cancelled');
      } else {
        logger.error('task failed', { taskId: this.task.id, error: String(e), stack: (e as Error).stack });
        this.task.error = (e as Error).message;
        this.save();
        this.activity('error', 'Task failed', (e as Error).message);
        this.setStatus('failed', (e as Error).message);
      }
    }
  }

  private heuristicPlan(): TaskPlan {
    const kw = keywordsFrom(this.task.prompt);
    const local = this.task.scope.readDirs.length > 0;
    const steps = [
      local ? 'Crawl the authorised folders' : null,
      'Search the web for starting points',
      'Explore connected pages by relevance',
      'Extract and rank relevant passages',
      'Compile an extractive, sourced report',
      'Verify sources were actually explored',
    ].filter(Boolean) as string[];
    const ss = this.task.scope.siteSearch;
    if (ss) {
      steps.splice(local ? 1 : 0, 1, `Search ${new URL(ss.url).hostname.replace(/^www\./, '')} for “${ss.query}” in the tab`);
      kw.unshift(...keywordsFrom(ss.query, 3));
    }
    return {
      objective: this.task.prompt,
      successCriteria: ['A report citing explored sources is produced'],
      steps: steps.map((t, i) => ({ id: `s${i + 1}`, title: t, status: 'pending' })),
      searchQueries: [keywordsFrom(this.task.prompt.replace(/https?:\/\/\S+/g, ''), 8).join(' ')].filter(Boolean),
      startUrls: (this.task.prompt.match(/https?:\/\/\S+/g) || []).slice(0, 5),
      localPaths: [],
      keywords: kw,
      consequentialActions: [],
      needsDesktop: false,
      revision: 1,
    };
  }

  private async planWithModel(provider: ModelProvider): Promise<TaskPlan> {
    const s = this.task.scope;
    const schema = z.toJSONSchema(planSchema, { target: 'draft-7' }) as Record<string, unknown>;
    delete schema.$schema;
    const msg: Message = {
      role: 'user',
      parts: [{ type: 'text', text: `Objective: ${this.task.prompt}\n\nAuthorised folders (read): ${s.readDirs.join(', ') || 'none'}\nWritable folders: ${s.writeDirs.join(', ') || 'none'}\nAllowed domains: ${s.allowedDomains.join(', ') || 'any'}\nDesktop control allowed: ${s.allowDesktop}\n\nCall submit_plan.` }],
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await withRetries(() => provider.chat({ system: plannerPrompt(this.task), messages: [msg], tools: [{ name: 'submit_plan', description: 'Submit the execution plan.', inputSchema: schema }], maxTokens: 8000 }));
        this.addUsage(res.usage);
        const call = res.message.parts.find((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call' && p.name === 'submit_plan');
        const parsed = call ? planSchema.safeParse(call.input) : null;
        if (parsed?.success) {
          const p = parsed.data;
          return {
            objective: p.objective,
            successCriteria: p.success_criteria,
            steps: p.steps.map((t, i) => ({ id: `s${i + 1}`, title: t, status: 'pending' })),
            searchQueries: p.search_queries,
            startUrls: p.start_urls,
            localPaths: p.local_paths,
            keywords: [...new Set([...p.keywords.flatMap((k) => keywordsFrom(k, 3)), ...keywordsFrom(this.task.prompt, 8)])],
            consequentialActions: p.consequential_actions,
            needsDesktop: p.needs_desktop,
            revision: 1,
          };
        }
      }
      throw new Error('planner did not return a valid plan');
    } catch (e) {
      if (e instanceof ProviderError && !e.retryable) throw e;
      this.activity('warning', 'AI planning failed — using a basic plan', (e as Error).message);
      return this.heuristicPlan();
    }
  }

  private async ensurePermissions(plan: TaskPlan) {
    const s = this.task.scope;
    const needs: string[] = [];
    const wantsFiles = plan.localPaths.length > 0 || /\b(my (files?|folders?|documents?|downloads|desktop|computer|videos?|projects?)|this (folder|computer|directory|video|document)|on (this|my) (computer|mac)|local (files?|folders?)|project folder)\b/i.test(this.task.prompt);
    if (wantsFiles && s.readDirs.length === 0) needs.push(`Folder access${plan.localPaths.length ? ` (planner suggested: ${plan.localPaths.join(', ')})` : ''}`);
    if (plan.needsDesktop && !s.allowDesktop) needs.push('Desktop control (screen observation, accessibility, keyboard & mouse)');
    if (!needs.length) return;
    const ok = await this.confirm('permission', 'Spidyy needs access to continue', 'Grant the access below, or continue without it (Spidyy will work within what is already allowed).', needs);
    if (!ok) this.activity('permission', 'Continuing without extra access');
  }

  private addUsage(u: { inputTokens: number; outputTokens: number }) {
    this.task.usage.inputTokens += u.inputTokens;
    this.task.usage.outputTokens += u.outputTokens;
  }

  // ------------------------------------------------------------------ Claude (your login) brain
  private brainPlan(): TaskPlan {
    const urls = (this.task.prompt.match(/https?:\/\/\S+/g) || []).slice(0, 5);
    return {
      objective: this.task.prompt,
      successCriteria: ['The objective is achieved and verified against real state'],
      steps: ['Understand the objective and plan (update_plan)', 'Research and crawl what is needed', 'Act with Spidyy tools in the visible browser / permitted files', 'Verify the real result', 'Finish with a sourced summary'].map((t, i) => ({ id: `s${i + 1}`, title: t, status: 'pending' as const })),
      searchQueries: [],
      startUrls: urls,
      localPaths: [],
      keywords: keywordsFrom(this.task.prompt),
      consequentialActions: [],
      needsDesktop: false,
      revision: 1,
    };
  }

  /** MCP toolset for this task, available only to the brain session holding the task's token. */
  brainToolset(token: string): McpToolset | null {
    if (!this.brainTools || !this.brainToken) return null;
    const a = Buffer.from(token);
    const b = Buffer.from(this.brainToken);
    if (a.length !== b.length || !a.equals(b)) return null;
    const tools = this.brainTools;
    return {
      tools: () => tools.specs().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      call: (name, input) => this.brainCall(tools, name, input),
    };
  }

  private async brainCall(tools: ToolRegistry, name: string, input: Record<string, unknown>): Promise<McpToolResult> {
    if (this.finished) return { content: [{ type: 'text', text: 'The task is already finished. Stop now.' }] };
    try {
      await this.checkpoint();
    } catch {
      return { content: [{ type: 'text', text: 'The user stopped this task. Stop now and do not call more tools.' }], isError: true };
    }
    this.deps.store.audit(this.task.id, 'agent', name, input);
    const out: ToolOutput = await tools.execute(name, input);
    if (out.isError) this.activity('warning', `${name}: ${truncate(out.text, 160)}`);
    const inbox = this.inbox.splice(0);
    const status = this.finished ? '' : `\n\n[status] ${this.crawlDigest(6, false)}${inbox.length ? '\n[user] ' + inbox.join('\n[user] ') : ''}`;
    return {
      content: [{ type: 'text', text: truncate(out.text, 30000) + status }, ...(out.images || []).map((im) => ({ type: 'image' as const, data: im.data, mimeType: im.mediaType }))],
      isError: out.isError,
    };
  }

  private endBrain() {
    this.brainSession?.kill();
    this.brainSession = null;
    this.brainTools = null;
    this.brainToken = null;
  }

  private async brainLoop(brain: BrainConfig) {
    if (!brain.cli) throw new Error('Claude Code is not installed or not found. Install it (https://claude.com/claude-code), sign in with "claude" → /login, then try again — or pick another AI model in Settings.');
    if (!brain.mcpBase) throw new Error('Spidyy\'s local tool endpoint is not running, so Claude cannot use Spidyy\'s tools. Restart Spidyy.');
    const tools = buildTools(this);
    this.brainTools = tools;
    this.brainToken = randomBytes(24).toString('hex');
    const names = tools.specs().map((t) => t.name);
    const system = `${executorPrompt(this.task, names)}

You are running inside Spidyy with Claude as the reasoning engine. Your ONLY tools are Spidyy's tools, exposed as mcp__spidyy__<name> (e.g. mcp__spidyy__browser_snapshot, mcp__spidyy__finish). Use them for everything; you have no shell or file-editing tools of your own. Plain text you write is shown to the user in Spidyy's activity feed, so keep it to one short sentence per step. The task ends only when mcp__spidyy__finish succeeds.`;
    let nudges = 0;
    await new Promise<void>((resolve, reject) => {
      const session = new ClaudeBrainSession(brain.cli, {
        systemPrompt: system,
        firstMessage: this.openingMessage(),
        mcpUrl: `${brain.mcpBase}/mcp/task/${this.task.id}`,
        mcpToken: this.brainToken!,
        model: brain.model,
        cwd: this.taskDir,
        onText: (t) => this.activity('think', truncate(t, 600)),
        onResult: (r) => {
          this.addUsage({ inputTokens: r.inputTokens, outputTokens: r.outputTokens });
          this.save();
          if (this.finished || this.cancelled) return session.end();
          if (r.isError) {
            const msg = /not logged in|login|authenticat|\/login/i.test(r.text) ? 'Claude is not signed in. Open Terminal, run: claude  — then type /login and sign in, and start the task again.' : `Claude stopped: ${truncate(r.text, 300)}`;
            this.task.error = msg;
            session.end();
            return;
          }
          if (++nudges > 3) {
            this.task.error = 'Claude stopped without finishing the task.';
            return session.end();
          }
          session.send(`${this.inbox.splice(0).join('\n')}\nContinue working with the Spidyy tools. When the objective is achieved, call mcp__spidyy__finish with verification checks. If you need the user, call mcp__spidyy__ask_user.`);
        },
        onExit: (code, stderr) => {
          if (this.finished) return resolve();
          if (this.cancelled) return reject(new CancelledError());
          if (this.task.error) return resolve();
          if (code === null || code === 0) return resolve();
          const notLogged = /not logged in|please run \/login|invalid api key|authentication/i.test(stderr);
          reject(new Error(notLogged ? 'Claude is not signed in. Open Terminal, run: claude  — then type /login and sign in, and start the task again.' : `Claude exited (code ${code}): ${truncate(stderr || 'no output', 400)}`));
        },
      });
      this.brainSession = session;
      session.start();
    });
  }

  private openingMessage(): string {
    const plan = this.task.plan!;
    const history = this.deps.store
      .listActivity(this.task.id)
      .filter((a) => a.kind === 'user' && !/^(You took manual control|Control returned)/.test(a.title))
      .map((a) => `- ${a.title}`);
    const followUpIntro = this.followUp
      ? `This is a FOLLOW-UP in an ongoing conversation about this task. The browser tab is still where the last run left it.\nPrevious result: ${this.task.summary || this.task.error || 'not finished'}\nUser messages so far:\n${history.join('\n') || '-'}\n\nNEW INSTRUCTION FROM THE USER (do this now): ${this.followUp}\nRe-observe the current state first, update the plan if needed, and finish with verification as usual.\n\n`
      : '';
    return `${followUpIntro}${this.followUp ? 'Original objective' : 'User objective'}: ${this.task.prompt}\n\nCurrent plan (v${plan.revision}):\n${plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n')}\nSuccess criteria:\n${plan.successCriteria.map((c) => `- ${c}`).join('\n')}\nSuggested search queries: ${plan.searchQueries.join(' | ') || '-'}\nStart URLs: ${plan.startUrls.join(', ') || '-'}\nConsequential actions needing approval: ${plan.consequentialActions.join(', ') || '-'}\n\n${this.crawlDigest(10, true)}\n\nBegin.`;
  }

  private async agentLoop(provider: ModelProvider) {
    const tools = buildTools(this);
    const specs = tools.specs();
    const system = executorPrompt(this.task, specs.map((t) => t.name));
    const messages: Message[] = [{ role: 'user', parts: [{ type: 'text', text: this.openingMessage() }] }];
    let nudges = 0;
    for (let turn = 0; turn < MAX_TURNS && !this.finished; turn++) {
      await this.checkpoint();
      if (provider.id !== 'anthropic') compactHistory(messages);
      const res = await withRetries(() => provider.chat({ system, messages, tools: specs, maxTokens: 16000 }), 3, (ms, why) =>
        this.activity('warning', `Model busy — waiting ${Math.round(ms / 1000)}s and retrying`, why),
      );
      this.addUsage(res.usage);
      this.save();
      messages.push(res.message);
      for (const p of res.message.parts) if (p.type === 'text' && p.text.trim()) this.activity('think', truncate(p.text.trim(), 600));
      if (res.stopReason === 'refusal') throw new Error('The model declined this request.');
      const calls = res.message.parts.filter((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call');
      if (!calls.length) {
        if (++nudges > 3) throw new Error('The model stopped without finishing the task.');
        messages.push({ role: 'user', parts: [{ type: 'text', text: `${this.inbox.splice(0).join('\n')}\nContinue working with the tools. When the objective is achieved, call finish with verification checks. If you need the user, call ask_user.` }] });
        continue;
      }
      nudges = 0;
      const results: Part[] = [];
      for (const call of calls) {
        if (this.finished) {
          results.push({ type: 'tool_result', id: call.id, content: 'Skipped: task already finished.' });
          continue;
        }
        await this.checkpoint();
        this.deps.store.audit(this.task.id, 'agent', call.name, call.input);
        const out = await tools.execute(call.name, call.input);
        if (out.isError) this.activity('warning', `${call.name}: ${truncate(out.text, 160)}`);
        results.push({ type: 'tool_result', id: call.id, content: truncate(out.text, 30000), images: out.images, isError: out.isError });
      }
      const digest = this.crawlDigest(6, false);
      const inbox = this.inbox.splice(0);
      results.push({ type: 'text', text: `[status] turn ${turn + 1}/${MAX_TURNS} · ${digest}${inbox.length ? '\n[user] ' + inbox.join('\n[user] ') : ''}` });
      messages.push({ role: 'user', parts: results });
    }
    if (!this.finished) throw new Error(`Reached the ${MAX_TURNS}-turn limit without a verified result.`);
  }

  /** No-model mode: real search + crawl + extractive ranking. Clearly labelled as not AI-synthesised. */
  private async deterministicRun() {
    const plan = this.task.plan!;
    const step = (i: number, status: PlanStep['status']) => {
      if (plan.steps[i]) plan.steps[i].status = status;
      this.save();
    };
    let si = 0;
    if (this.task.scope.readDirs.length) {
      step(si, 'active');
      for (const dir of this.task.scope.readDirs) {
        await this.checkpoint();
        this.activity('action', `Crawling folder ${dir}`);
        const files = await crawlLocal(dir, this.guard, this.graph, { maxFiles: 2000, maxDepth: 6, keywords: plan.keywords, parseContents: true });
        this.activity('discovery', `Found ${files.length} files in ${path.basename(dir)}`);
      }
      step(si++, 'done');
    }
    step(si, 'active');
    let skipSearch = plan.startUrls.length > 0 && this.task.scope.allowedDomains.length > 0; // user pinned the sources
    const ss = this.task.scope.siteSearch;
    if (ss) {
      await this.checkpoint();
      this.activity('action', `Opening ${ss.url} to search for “${ss.query}”`);
      const ok = await this.deps.browser.lock.run(() => this.tabCrawler.searchOnSite(ss.url, ss.query)).catch((e) => {
        this.activity('warning', 'Site search failed', (e as Error).message.split('\n')[0]);
        return false;
      });
      if (ok) skipSearch = true;
    }
    for (const q of skipSearch ? [] : plan.searchQueries.slice(0, 2)) {
      await this.checkpoint();
      const searchNode = this.graph.ensure({ id: this.graph.nodeIdFor('search', q), kind: 'search', label: `🔎 ${truncate(q, 60)}`, location: null, status: 'exploring', depth: 0, score: 1, parentId: this.taskNodeId(), discoverySource: 'planner', reason: 'web search' })[0];
      this.graph.link(this.taskNodeId(), searchNode.id, 'discovered_from');
      try {
        this.activity('action', `Searching the web: “${truncate(q, 100)}”`);
        const results = await this.deps.browser.lock.run(() => browserSearch(this.deps.browser, q));
        for (const r of results) this.crawl.frontier.discover({ location: r.url, kind: 'webpage', label: r.title, anchorText: `${r.title} ${r.snippet}`, parentId: searchNode.id, depth: 0, source: 'search', edgeKind: 'discovered_from', priority: 0.95 - r.rank * 0.04, reason: `search result #${r.rank}` });
        this.graph.patch(searchNode.id, { status: 'explored' });
        this.activity('discovery', `${results.length} search results added to the frontier`);
      } catch (e) {
        this.graph.patch(searchNode.id, { status: e instanceof SearchBlockedError ? 'blocked' : 'failed', error: (e as Error).message });
        this.activity('warning', 'Search failed', (e as Error).message);
      }
    }
    for (const u of plan.startUrls) this.crawl.frontier.discover({ location: u, kind: 'webpage', label: u, parentId: this.taskNodeId(), depth: 0, source: 'user', priority: 1, reason: 'URL in request' });
    step(si++, 'done');
    step(si, 'active');
    // Visible crawl: the Spidyy tab walks the frontier page by page while background helpers
    // (if any) read documents and side branches in parallel.
    this.activity('action', 'Crawling in the Spidyy browser tab', 'Watch the spider walk each page, touch links and extract passages.');
    let tabDone = false;
    let tabError: unknown = null;
    // Always handled: a stop/cancel while the tab crawler is mid-page must never become an
    // unhandled rejection (which would take down the whole runtime).
    const tabRun = this.tabCrawler
      .run({ maxPages: this.task.scope.limits.maxResources, shouldStop: () => !!this.crawl.stopReason || this.cancelled })
      .catch((e) => {
        tabError = e;
        return 0;
      })
      .finally(() => (tabDone = true));
    let lastReprioritise = Date.now();
    while (!tabDone) {
      await this.checkpoint();
      if (Date.now() - lastReprioritise > 8000) {
        lastReprioritise = Date.now();
        const promoted = this.crawl.frontier.reprioritise();
        if (promoted) this.activity('plan', `Promoted ${promoted} newly relevant resources`);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    const pages = await tabRun;
    if (tabError) throw tabError;
    this.activity('discovery', `Tab crawl finished: ${pages} pages crawled in the browser`, this.crawl.stopReason || undefined);
    let idleSince = 0;
    while (true) {
      await this.checkpoint();
      if (this.crawl.busy()) idleSince = 0;
      else idleSince ||= Date.now();
      if (idleSince && Date.now() - idleSince > 5000) break;
      if (this.crawl.stopReason) break;
      if (Date.now() - lastReprioritise > 8000) {
        lastReprioritise = Date.now();
        const promoted = this.crawl.frontier.reprioritise();
        if (promoted) this.activity('plan', `Promoted ${promoted} newly relevant resources`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    step(si++, 'done');
    step(si++, 'done');
    step(si, 'active');
    const report = this.extractiveReport();
    step(si++, 'done');
    step(si, 'active');
    await this.finish({ summary: 'Extractive crawl report compiled (no AI model configured).', report_markdown: report, verifications: [{ criterion: 'Report cites explored sources', check: { type: 'report_sources_explored', min_sources: 1 } }] });
    step(si, this.finished && !this.task.error ? 'done' : 'skipped');
  }

  private extractiveReport(): string {
    const nodes = this.graph.nodes();
    const ev = this.graph.evidence().filter((e) => e.kind === 'passage');
    const byNode = new Map<string, typeof ev>();
    for (const e of ev) byNode.set(e.nodeId, [...(byNode.get(e.nodeId) || []), e]);
    const ranked = [...byNode.entries()].map(([id, list]) => ({ node: nodes.find((n) => n.id === id)!, list: list.sort((a, b) => b.score - a.score) })).filter((x) => x.node).sort((a, b) => b.list[0].score - a.list[0].score).slice(0, 15);
    const st = this.crawl.frontier.stats();
    const files = nodes.filter((n) => n.kind === 'file');
    const cats: Record<string, number> = {};
    for (const f of files) cats[String(f.meta.category || 'other')] = (cats[String(f.meta.category || 'other')] || 0) + 1;
    const lines = [
      `# Spidyy crawl report`,
      ``,
      `> **Objective:** ${this.task.prompt}`,
      `>`,
      `> No AI model is configured, so this report is **extractive**: passages are ranked by keyword relevance, not summarised or reasoned over. Add an Anthropic or OpenAI key in Settings for synthesised results.`,
      ``,
      `**Exploration:** ${st.byStatus.explored} resources explored (${st.domains} domains discovered) · ${st.byStatus.queued} still queued · ${st.byStatus.failed} failed · ${st.byStatus.blocked} blocked. Keywords: ${this.crawl.frontier.getKeywords().join(', ')}.`,
      ``,
    ];
    if (files.length) {
      lines.push(`## Local files (${files.length})`, '', Object.entries(cats).map(([k, v]) => `- ${k}: ${v}`).join('\n'), '');
      const top = files.sort((a, b) => b.score - a.score || Number(b.meta.mtime || 0) - Number(a.meta.mtime || 0)).slice(0, 20);
      lines.push(...top.map((f) => `- \`${f.location}\` (${f.meta.category}, ${Math.round(Number(f.meta.size || 0) / 1024)} KB)`), '');
    }
    if (ranked.length) {
      lines.push(`## Most relevant sources`, '');
      for (const { node, list } of ranked) {
        lines.push(`### ${node.label}`, node.location ? `${node.location}` : '', '');
        for (const e of list.slice(0, 3)) lines.push(`- ${truncate(e.text, 500)}`);
        lines.push('');
      }
    } else lines.push('No relevant passages were extracted.');
    return lines.join('\n');
  }

  getReport(): string | null {
    if (this.report) return this.report;
    const p = path.join(this.taskDir, 'report.md');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  }

  pendingConfirmations(): ConfirmationRequest[] {
    return [...this.confirmations.values()].map((c) => c.req);
  }
}

/**
 * Keeps long agent loops affordable: tool results older than the last few turns are shortened
 * (page snapshots dominate token use). Not used for Anthropic, whose thinking blocks require
 * the history to be replayed unchanged.
 */
function compactHistory(messages: Message[], keepLast = 6) {
  for (let i = 0; i < messages.length - keepLast; i++) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    for (const p of m.parts) {
      if (p.type === 'tool_result' && p.content.length > 600) {
        p.content = p.content.slice(0, 500) + '\n…[older tool output trimmed to save context]';
        p.images = undefined;
      }
    }
  }
}

function isTerminal(s: TaskStatus) {
  return s === 'completed' || s === 'failed' || s === 'cancelled';
}

function statusLabel(s: TaskStatus): string {
  return ({
    created: 'Task created', analysing: 'Analysing the objective', planning: 'Planning', awaiting_permission: 'Waiting for permission', ready: 'Ready', running: 'Running',
    paused: 'Paused', awaiting_confirmation: 'Waiting for you', verifying: 'Verifying results', completed: 'Completed — verified', failed: 'Failed', cancelled: 'Cancelled',
  } as Record<TaskStatus, string>)[s];
}
