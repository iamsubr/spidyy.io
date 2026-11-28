// Sources, crawl runs and raw artifact metadata (the artifact bytes live in the ArtifactStore).
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { j, nowIso, NotFoundError, pj, type Row } from './common';

export type SourceKind = 'website' | 'competitor_site' | 'product_page' | 'ecommerce' | 'reviews' | 'social' | 'youtube' | 'ad_library' | 'news' | 'integration' | 'other';
export interface Source {
  id: string;
  workspaceId: string;
  kind: SourceKind;
  name: string;
  baseUrl: string;
  identity: string | null;
  reliability: number;
  termsNote: string | null;
  active: boolean;
  createdAt: string;
}
export interface CrawlRun {
  id: string;
  workspaceId: string;
  sourceId: string | null;
  method: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  error: string | null;
  idempotencyKey: string | null;
  startedAt: string;
  finishedAt: string | null;
  stats: Record<string, unknown>;
}
export interface RawArtifact {
  id: string;
  workspaceId: string;
  sourceId: string | null;
  crawlRunId: string | null;
  url: string;
  contentHash: string;
  storageKey: string;
  contentType: string;
  byteSize: number;
  title: string | null;
  textExcerpt: string | null;
  collectionMethod: string;
  capturedAt: string;
  sourcePublishedAt: string | null;
  metadata: Record<string, unknown>;
  lastSeenAt: string | null;
  seenCount: number;
}

const toSource = (r: Row): Source => ({ id: r.id as string, workspaceId: r.workspace_id as string, kind: r.kind as SourceKind, name: r.name as string, baseUrl: r.base_url as string, identity: (r.identity as string) ?? null, reliability: Number(r.reliability), termsNote: (r.terms_note as string) ?? null, active: !!r.active, createdAt: r.created_at as string });
const toRun = (r: Row): CrawlRun => ({ id: r.id as string, workspaceId: r.workspace_id as string, sourceId: (r.source_id as string) ?? null, method: r.method as string, status: r.status as CrawlRun['status'], attempts: Number(r.attempts), error: (r.error as string) ?? null, idempotencyKey: (r.idempotency_key as string) ?? null, startedAt: r.started_at as string, finishedAt: (r.finished_at as string) ?? null, stats: pj(r.stats, {}) });
export const toArtifact = (r: Row): RawArtifact => ({ id: r.id as string, workspaceId: r.workspace_id as string, sourceId: (r.source_id as string) ?? null, crawlRunId: (r.crawl_run_id as string) ?? null, url: r.url as string, contentHash: r.content_hash as string, storageKey: r.storage_key as string, contentType: r.content_type as string, byteSize: Number(r.byte_size), title: (r.title as string) ?? null, textExcerpt: (r.text_excerpt as string) ?? null, collectionMethod: r.collection_method as string, capturedAt: r.captured_at as string, sourcePublishedAt: (r.source_published_at as string) ?? null, metadata: pj(r.metadata, {}), lastSeenAt: (r.last_seen_at as string) ?? (r.captured_at as string), seenCount: Number(r.seen_count ?? 1) });

export function baseUrlOf(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host.toLowerCase()}`;
}

export class SourceRepo {
  constructor(private db: DatabaseSync) {}

  upsert(workspaceId: string, s: { kind: SourceKind; name?: string; baseUrl: string; identity?: string; reliability?: number; termsNote?: string }): Source {
    const baseUrl = baseUrlOf(s.baseUrl);
    const existing = this.db.prepare('SELECT * FROM sources WHERE workspace_id = ? AND base_url = ?').get(workspaceId, baseUrl) as Row | undefined;
    if (existing) {
      if (s.reliability !== undefined || s.termsNote !== undefined || s.name) {
        this.db.prepare('UPDATE sources SET name = ?, reliability = ?, terms_note = ?, kind = ? WHERE id = ? AND workspace_id = ?').run(
          s.name ?? (existing.name as string), s.reliability ?? Number(existing.reliability), s.termsNote ?? ((existing.terms_note as string) ?? null), s.kind ?? existing.kind, existing.id as string, workspaceId);
      }
      return this.get(workspaceId, existing.id as string);
    }
    const id = newId('src');
    this.db.prepare('INSERT INTO sources (id, workspace_id, kind, name, base_url, identity, reliability, terms_note, active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)').run(
      id, workspaceId, s.kind, s.name || new URL(baseUrl).host, baseUrl, s.identity ?? new URL(baseUrl).host, s.reliability ?? 0.7, s.termsNote ?? null, nowIso());
    return this.get(workspaceId, id);
  }

  get(workspaceId: string, id: string): Source {
    const r = this.db.prepare('SELECT * FROM sources WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('source not found');
    return toSource(r);
  }

  list(workspaceId: string): Source[] {
    return (this.db.prepare('SELECT * FROM sources WHERE workspace_id = ? ORDER BY created_at').all(workspaceId) as Row[]).map(toSource);
  }

  freshness(workspaceId: string, id: string) {
    const src = this.get(workspaceId, id);
    const a = this.db.prepare('SELECT COUNT(*) AS n, MAX(captured_at) AS last FROM raw_artifacts WHERE workspace_id = ? AND source_id = ?').get(workspaceId, id) as Row;
    const runs = this.db.prepare("SELECT COUNT(*) AS n, SUM(status = 'succeeded') AS ok, SUM(status = 'failed') AS failed, MAX(started_at) AS last FROM crawl_runs WHERE workspace_id = ? AND source_id = ?").get(workspaceId, id) as Row;
    const last = (a.last as string) ?? null;
    return {
      source: src,
      artifacts: Number(a.n),
      lastCapturedAt: last,
      ageHours: last ? Math.round(((Date.now() - Date.parse(last)) / 36e5) * 10) / 10 : null,
      runs: Number(runs.n),
      runSuccessRate: Number(runs.n) ? Number(runs.ok || 0) / Number(runs.n) : null,
      failedRuns: Number(runs.failed || 0),
    };
  }

  // ---- crawl runs ----
  startRun(workspaceId: string, r: { sourceId: string | null; method: string; idempotencyKey?: string }): { run: CrawlRun; reused: boolean } {
    if (r.idempotencyKey) {
      const ex = this.db.prepare('SELECT * FROM crawl_runs WHERE workspace_id = ? AND idempotency_key = ?').get(workspaceId, r.idempotencyKey) as Row | undefined;
      if (ex) return { run: toRun(ex), reused: true };
    }
    const id = newId('run');
    this.db.prepare('INSERT INTO crawl_runs (id, workspace_id, source_id, method, status, attempts, idempotency_key, started_at) VALUES (?,?,?,?,?,1,?,?)').run(id, workspaceId, r.sourceId, r.method, 'running', r.idempotencyKey ?? null, nowIso());
    return { run: this.getRun(workspaceId, id), reused: false };
  }

  finishRun(workspaceId: string, id: string, status: 'succeeded' | 'failed', error?: string, stats?: Record<string, unknown>) {
    this.db.prepare('UPDATE crawl_runs SET status = ?, error = ?, finished_at = ?, stats = ? WHERE id = ? AND workspace_id = ?').run(status, error ?? null, nowIso(), j(stats ?? {}), id, workspaceId);
  }

  getRun(workspaceId: string, id: string): CrawlRun {
    const r = this.db.prepare('SELECT * FROM crawl_runs WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('crawl run not found');
    return toRun(r);
  }

  listRuns(workspaceId: string, opts: { sourceId?: string; limit?: number } = {}): CrawlRun[] {
    const rows = opts.sourceId
      ? this.db.prepare('SELECT * FROM crawl_runs WHERE workspace_id = ? AND source_id = ? ORDER BY started_at DESC LIMIT ?').all(workspaceId, opts.sourceId, opts.limit ?? 100)
      : this.db.prepare('SELECT * FROM crawl_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT ?').all(workspaceId, opts.limit ?? 100);
    return (rows as Row[]).map(toRun);
  }

  // ---- raw artifacts ----
  findArtifact(workspaceId: string, url: string, contentHash: string): RawArtifact | null {
    const r = this.db.prepare('SELECT * FROM raw_artifacts WHERE workspace_id = ? AND url = ? AND content_hash = ?').get(workspaceId, url, contentHash) as Row | undefined;
    return r ? toArtifact(r) : null;
  }

  /** Records that identical content was seen again (keeps the latest sighting time). */
  markSeen(workspaceId: string, id: string, at: string) {
    this.db.prepare('UPDATE raw_artifacts SET seen_count = seen_count + 1, last_seen_at = MAX(COALESCE(last_seen_at, captured_at), ?) WHERE workspace_id = ? AND id = ?').run(at, workspaceId, id);
  }

  insertArtifact(a: Omit<RawArtifact, 'id' | 'lastSeenAt' | 'seenCount'>): RawArtifact {
    const id = newId('art');
    this.db.prepare(`INSERT INTO raw_artifacts (id, workspace_id, source_id, crawl_run_id, url, content_hash, storage_key, content_type, byte_size, title, text_excerpt, collection_method, captured_at, source_published_at, metadata)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, a.workspaceId, a.sourceId, a.crawlRunId, a.url, a.contentHash, a.storageKey, a.contentType, a.byteSize, a.title, a.textExcerpt, a.collectionMethod, a.capturedAt, a.sourcePublishedAt, j(a.metadata));
    this.db.prepare('INSERT INTO knowledge_fts (workspace_id, kind, ref_id, title, body) VALUES (?,?,?,?,?)').run(a.workspaceId, 'artifact', id, a.title ?? a.url, (a.textExcerpt ?? '').slice(0, 20000));
    return this.getArtifact(a.workspaceId, id);
  }

  getArtifact(workspaceId: string, id: string): RawArtifact {
    const r = this.db.prepare('SELECT * FROM raw_artifacts WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('artifact not found');
    return toArtifact(r);
  }

  listArtifacts(workspaceId: string, limit = 100): RawArtifact[] {
    return (this.db.prepare('SELECT * FROM raw_artifacts WHERE workspace_id = ? ORDER BY captured_at DESC LIMIT ?').all(workspaceId, limit) as Row[]).map(toArtifact);
  }
}
