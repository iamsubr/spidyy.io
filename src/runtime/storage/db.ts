// Local-first persistence on SQLite (node:sqlite, built into Node 22.13+/Electron 45).
// Tables: tasks, nodes (resources + graph nodes, incl. crawl-frontier fields), edges, evidence,
// activity, confirmations, settings, audit.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Activity,
  AppSettings,
  ConfirmationRequest,
  Evidence,
  GraphEdge,
  GraphNode,
  Task,
} from '../../shared/types';
import { DEFAULT_LIMITS } from '../../shared/types';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, prompt TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  scope TEXT NOT NULL, plan TEXT, provider TEXT, model TEXT,
  summary TEXT, report_path TEXT, error TEXT, usage TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0}'
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, label TEXT NOT NULL, location TEXT, status TEXT,
  depth INTEGER NOT NULL DEFAULT 0, score REAL NOT NULL DEFAULT 0, parent_id TEXT,
  discovered_at INTEGER NOT NULL, discovery_source TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT, reason TEXT, meta TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (task_id, id)
);
CREATE INDEX IF NOT EXISTS nodes_status ON nodes(task_id, status, score);
CREATE TABLE IF NOT EXISTS edges (
  id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  src TEXT NOT NULL, dst TEXT NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY (task_id, id)
);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL, data TEXT
);
CREATE INDEX IF NOT EXISTS activity_task ON activity(task_id, at);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, items TEXT,
  created_at INTEGER NOT NULL, resolved TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, task_id TEXT, actor TEXT NOT NULL,
  action TEXT NOT NULL, detail TEXT
);
`;

export const DEFAULT_SETTINGS: AppSettings = {
  provider: {
    active: 'anthropic',
    anthropicModel: 'claude-opus-5-5',
    openaiModel: 'gpt-5',
    geminiModel: 'gemini-3.5-flash',
    effort: 'medium',
  },
  defaultLimits: DEFAULT_LIMITS,
  authorizedDirs: [],
  requireConfirmation: true,
  browserMode: 'spidyy',
  knowledgeCapture: true,
};

type Row = Record<string, unknown>;
const j = (v: unknown) => JSON.stringify(v ?? null);
const pj = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'spidyy.db'));
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---------- tasks ----------
  saveTask(t: Task): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id,prompt,status,created_at,updated_at,scope,plan,provider,model,summary,report_path,error,usage)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, scope=excluded.scope,
           plan=excluded.plan, provider=excluded.provider, model=excluded.model, summary=excluded.summary,
           report_path=excluded.report_path, error=excluded.error, usage=excluded.usage`,
      )
      .run(
        t.id, t.prompt, t.status, t.createdAt, t.updatedAt, j(t.scope), t.plan ? j(t.plan) : null,
        t.provider, t.model, t.summary, t.reportPath, t.error, j(t.usage),
      );
  }

  private rowToTask(r: Row): Task {
    return {
      id: r.id as string,
      prompt: r.prompt as string,
      status: r.status as Task['status'],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      scope: pj(r.scope, null as unknown as Task['scope']),
      plan: pj(r.plan, null),
      provider: (r.provider as string) ?? null,
      model: (r.model as string) ?? null,
      summary: (r.summary as string) ?? null,
      reportPath: (r.report_path as string) ?? null,
      error: (r.error as string) ?? null,
      usage: pj(r.usage, { inputTokens: 0, outputTokens: 0 }),
    };
  }

  getTask(id: string): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? this.rowToTask(r) : null;
  }

  listTasks(limit = 100): Task[] {
    return (this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit) as Row[]).map((r) =>
      this.rowToTask(r),
    );
  }

  deleteTask(id: string): void {
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  }

  // ---------- nodes ----------
  upsertNode(n: GraphNode): void {
    this.db
      .prepare(
        `INSERT INTO nodes (id,task_id,kind,label,location,status,depth,score,parent_id,discovered_at,discovery_source,attempts,error,reason,meta)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(task_id,id) DO UPDATE SET kind=excluded.kind, label=excluded.label, location=excluded.location,
           status=excluded.status, depth=excluded.depth, score=excluded.score, attempts=excluded.attempts,
           error=excluded.error, reason=excluded.reason, meta=excluded.meta`,
      )
      .run(
        n.id, n.taskId, n.kind, n.label, n.location, n.status, n.depth, n.score, n.parentId, n.discoveredAt,
        n.discoverySource, n.attempts, n.error, n.reason, j(n.meta),
      );
  }

  private rowToNode(r: Row): GraphNode {
    return {
      id: r.id as string,
      taskId: r.task_id as string,
      kind: r.kind as GraphNode['kind'],
      label: r.label as string,
      location: (r.location as string) ?? null,
      status: (r.status as GraphNode['status']) ?? null,
      depth: Number(r.depth),
      score: Number(r.score),
      parentId: (r.parent_id as string) ?? null,
      discoveredAt: Number(r.discovered_at),
      discoverySource: (r.discovery_source as string) ?? null,
      attempts: Number(r.attempts),
      error: (r.error as string) ?? null,
      reason: (r.reason as string) ?? null,
      meta: pj(r.meta, {}),
    };
  }

  getNode(taskId: string, id: string): GraphNode | null {
    const r = this.db.prepare('SELECT * FROM nodes WHERE task_id = ? AND id = ?').get(taskId, id) as Row | undefined;
    return r ? this.rowToNode(r) : null;
  }

  listNodes(taskId: string): GraphNode[] {
    return (this.db.prepare('SELECT * FROM nodes WHERE task_id = ? ORDER BY discovered_at').all(taskId) as Row[]).map(
      (r) => this.rowToNode(r),
    );
  }

  // ---------- edges ----------
  addEdge(e: GraphEdge): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO edges (id,task_id,src,dst,kind) VALUES (?,?,?,?,?)')
      .run(e.id, e.taskId, e.src, e.dst, e.kind);
    return Number(res.changes) > 0;
  }

  listEdges(taskId: string): GraphEdge[] {
    return (this.db.prepare('SELECT * FROM edges WHERE task_id = ?').all(taskId) as Row[]).map((r) => ({
      id: r.id as string,
      taskId: r.task_id as string,
      src: r.src as string,
      dst: r.dst as string,
      kind: r.kind as GraphEdge['kind'],
    }));
  }

  // ---------- evidence ----------
  addEvidence(e: Evidence): void {
    this.db
      .prepare('INSERT OR REPLACE INTO evidence (id,task_id,node_id,kind,text,source,score,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(e.id, e.taskId, e.nodeId, e.kind, e.text, e.source, e.score, e.createdAt);
  }

  listEvidence(taskId: string): Evidence[] {
    return (this.db.prepare('SELECT * FROM evidence WHERE task_id = ? ORDER BY created_at').all(taskId) as Row[]).map(
      (r) => ({
        id: r.id as string,
        taskId: r.task_id as string,
        nodeId: r.node_id as string,
        kind: r.kind as Evidence['kind'],
        text: r.text as string,
        source: r.source as string,
        score: Number(r.score),
        createdAt: Number(r.created_at),
      }),
    );
  }

  // ---------- activity ----------
  addActivity(a: Activity): void {
    this.db
      .prepare('INSERT INTO activity (id,task_id,kind,title,detail,at,data) VALUES (?,?,?,?,?,?,?)')
      .run(a.id, a.taskId, a.kind, a.title, a.detail ?? null, a.at, a.data ? j(a.data) : null);
  }

  listActivity(taskId: string, limit = 1000): Activity[] {
    return (
      this.db.prepare('SELECT * FROM activity WHERE task_id = ? ORDER BY at DESC LIMIT ?').all(taskId, limit) as Row[]
    )
      .reverse()
      .map((r) => ({
        id: r.id as string,
        taskId: r.task_id as string,
        kind: r.kind as Activity['kind'],
        title: r.title as string,
        detail: (r.detail as string) ?? undefined,
        at: Number(r.at),
        data: pj(r.data, undefined),
      }));
  }

  // ---------- confirmations ----------
  saveConfirmation(c: ConfirmationRequest): void {
    this.db
      .prepare(
        `INSERT INTO confirmations (id,task_id,kind,title,detail,items,created_at,resolved) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET resolved=excluded.resolved`,
      )
      .run(c.id, c.taskId, c.kind, c.title, c.detail, c.items ? j(c.items) : null, c.createdAt, c.resolved ?? null);
  }

  listConfirmations(taskId: string): ConfirmationRequest[] {
    return (
      this.db.prepare('SELECT * FROM confirmations WHERE task_id = ? ORDER BY created_at').all(taskId) as Row[]
    ).map((r) => ({
      id: r.id as string,
      taskId: r.task_id as string,
      kind: r.kind as ConfirmationRequest['kind'],
      title: r.title as string,
      detail: r.detail as string,
      items: pj(r.items, undefined),
      createdAt: Number(r.created_at),
      resolved: (r.resolved as ConfirmationRequest['resolved']) ?? undefined,
    }));
  }

  // ---------- settings ----------
  getSettings(): AppSettings {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as Row | undefined;
    const stored = pj<Partial<AppSettings>>(r?.value, {});
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      provider: { ...DEFAULT_SETTINGS.provider, ...(stored.provider || {}) },
      defaultLimits: { ...DEFAULT_SETTINGS.defaultLimits, ...(stored.defaultLimits || {}) },
    };
  }

  saveSettings(s: AppSettings): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)").run(j(s));
  }

  // ---------- audit ----------
  audit(taskId: string | null, actor: 'user' | 'agent' | 'system', action: string, detail?: unknown): void {
    this.db
      .prepare('INSERT INTO audit (at, task_id, actor, action, detail) VALUES (?,?,?,?,?)')
      .run(Date.now(), taskId, actor, action, detail === undefined ? null : j(detail));
  }

  listAudit(taskId: string): { at: number; actor: string; action: string; detail: unknown }[] {
    return (this.db.prepare('SELECT * FROM audit WHERE task_id = ? ORDER BY id').all(taskId) as Row[]).map((r) => ({
      at: Number(r.at),
      actor: r.actor as string,
      action: r.action as string,
      detail: pj(r.detail, null),
    }));
  }
}
