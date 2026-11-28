// Operational records: processing runs (versioned extraction history), the job queue with
// retries, LLM usage/cost, the audit log, quality metrics and retention.
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { j, nowIso, pj, type Row } from './common';

export interface ProcessingRun {
  id: string;
  rawArtifactId: string;
  extractor: string;
  extractionVersion: string;
  model: string | null;
  promptVersion: string | null;
  status: 'running' | 'succeeded' | 'failed';
  observationsCreated: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}
const toRun = (r: Row): ProcessingRun => ({ id: r.id as string, rawArtifactId: r.raw_artifact_id as string, extractor: r.extractor as string, extractionVersion: r.extraction_version as string, model: (r.model as string) ?? null, promptVersion: (r.prompt_version as string) ?? null, status: r.status as ProcessingRun['status'], observationsCreated: Number(r.observations_created), error: (r.error as string) ?? null, startedAt: r.started_at as string, finishedAt: (r.finished_at as string) ?? null });

export interface Job {
  id: string;
  workspaceId: string;
  kind: string;
  payload: Record<string, unknown>;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export class OpsRepo {
  constructor(private db: DatabaseSync) {}

  // ---- processing runs ----
  findRun(workspaceId: string, artifactId: string, extractor: string, version: string): ProcessingRun | null {
    const r = this.db.prepare('SELECT * FROM processing_runs WHERE workspace_id = ? AND raw_artifact_id = ? AND extractor = ? AND extraction_version = ?').get(workspaceId, artifactId, extractor, version) as Row | undefined;
    return r ? toRun(r) : null;
  }
  startRun(workspaceId: string, artifactId: string, extractor: string, version: string, model?: string | null, promptVersion?: string | null): ProcessingRun {
    const prior = this.findRun(workspaceId, artifactId, extractor, version);
    if (prior) {
      this.db.prepare("UPDATE processing_runs SET status = 'running', error = NULL, started_at = ?, finished_at = NULL WHERE id = ?").run(nowIso(), prior.id);
      return { ...prior, status: 'running' };
    }
    const id = newId('proc');
    this.db.prepare('INSERT INTO processing_runs (id, workspace_id, raw_artifact_id, extractor, extraction_version, model, prompt_version, status, started_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, workspaceId, artifactId, extractor, version, model ?? null, promptVersion ?? null, 'running', nowIso());
    return this.findRun(workspaceId, artifactId, extractor, version)!;
  }
  finishRun(id: string, status: 'succeeded' | 'failed', observationsCreated: number, usage: { tokensIn?: number; tokensOut?: number; costUsd?: number } = {}, error?: string) {
    this.db.prepare('UPDATE processing_runs SET status = ?, observations_created = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ?').run(status, observationsCreated, usage.tokensIn ?? 0, usage.tokensOut ?? 0, usage.costUsd ?? 0, error ?? null, nowIso(), id);
  }
  runsForArtifact(workspaceId: string, artifactId: string): ProcessingRun[] {
    return (this.db.prepare('SELECT * FROM processing_runs WHERE workspace_id = ? AND raw_artifact_id = ? ORDER BY started_at').all(workspaceId, artifactId) as Row[]).map(toRun);
  }

  // ---- jobs ----
  enqueue(workspaceId: string, kind: string, payload: Record<string, unknown>, opts: { dedupeKey?: string; maxAttempts?: number; delayMs?: number } = {}): { id: string; deduped: boolean } {
    if (opts.dedupeKey) {
      const ex = this.db.prepare('SELECT id FROM jobs WHERE workspace_id = ? AND dedupe_key = ?').get(workspaceId, opts.dedupeKey) as Row | undefined;
      if (ex) return { id: ex.id as string, deduped: true };
    }
    const id = newId('job');
    const now = nowIso();
    this.db.prepare('INSERT INTO jobs (id, workspace_id, kind, payload, status, attempts, max_attempts, run_after, dedupe_key, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?,?,?,?)').run(
      id, workspaceId, kind, j(payload), 'queued', opts.maxAttempts ?? 3, new Date(Date.now() + (opts.delayMs ?? 0)).toISOString(), opts.dedupeKey ?? null, now, now);
    return { id, deduped: false };
  }
  /** Atomically claims the next ready job. */
  claim(): Job | null {
    const r = this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY run_after LIMIT 1").get(nowIso()) as Row | undefined;
    if (!r) return null;
    const res = this.db.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'").run(nowIso(), r.id as string);
    if (Number(res.changes) === 0) return null;
    return { id: r.id as string, workspaceId: r.workspace_id as string, kind: r.kind as string, payload: pj(r.payload, {}), status: 'running', attempts: Number(r.attempts) + 1, maxAttempts: Number(r.max_attempts), lastError: (r.last_error as string) ?? null };
  }
  complete(id: string) {
    this.db.prepare("UPDATE jobs SET status = 'succeeded', updated_at = ? WHERE id = ?").run(nowIso(), id);
  }
  /** Exponential backoff; fails permanently after max attempts. */
  fail(job: Job, error: string) {
    const final = job.attempts >= job.maxAttempts;
    const backoff = Math.min(10 * 60_000, 2000 * 2 ** (job.attempts - 1));
    this.db.prepare('UPDATE jobs SET status = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?').run(final ? 'failed' : 'queued', error.slice(0, 2000), new Date(Date.now() + backoff).toISOString(), nowIso(), job.id);
  }
  jobStats(workspaceId: string) {
    const r = this.db.prepare("SELECT SUM(status='queued') q, SUM(status='running') r, SUM(status='succeeded') s, SUM(status='failed') f FROM jobs WHERE workspace_id = ?").get(workspaceId) as Row;
    return { queued: Number(r.q || 0), running: Number(r.r || 0), succeeded: Number(r.s || 0), failed: Number(r.f || 0) };
  }
  /** Recover jobs left 'running' by a crash. */
  requeueStale(olderThanMs = 10 * 60_000) {
    this.db.prepare("UPDATE jobs SET status = 'queued' WHERE status = 'running' AND updated_at < ?").run(new Date(Date.now() - olderThanMs).toISOString());
  }

  // ---- usage, audit ----
  recordUsage(workspaceId: string, u: { purpose: string; provider: string; model: string; promptVersion?: string; tokensIn: number; tokensOut: number; costUsd: number; latencyMs: number }) {
    this.db.prepare('INSERT INTO llm_usage (workspace_id, purpose, provider, model, prompt_version, tokens_in, tokens_out, cost_usd, latency_ms, at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(workspaceId, u.purpose, u.provider, u.model, u.promptVersion ?? null, u.tokensIn, u.tokensOut, u.costUsd, u.latencyMs, nowIso());
  }
  audit(workspaceId: string | null, actor: string, action: string, target?: string, detail?: unknown) {
    this.db.prepare('INSERT INTO audit_log (workspace_id, actor, action, target, detail, at) VALUES (?,?,?,?,?,?)').run(workspaceId, actor, action, target ?? null, detail === undefined ? null : j(detail), nowIso());
  }
  auditLog(workspaceId: string, limit = 200) {
    return (this.db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?').all(workspaceId, limit) as Row[]).map((r) => ({ at: r.at as string, actor: r.actor as string, action: r.action as string, target: (r.target as string) ?? null, detail: pj(r.detail, null) }));
  }

  // ---- quality metrics ----
  quality(workspaceId: string) {
    const one = (sql: string, ...a: (string | number)[]) => this.db.prepare(sql).get(workspaceId, ...a) as Row;
    const runs = one("SELECT COUNT(*) n, SUM(status='succeeded') ok FROM crawl_runs WHERE workspace_id = ?");
    const proc = one("SELECT COUNT(*) n, SUM(status='succeeded') ok, AVG((julianday(finished_at) - julianday(started_at)) * 86400000) ms FROM processing_runs WHERE workspace_id = ?");
    const arts = one('SELECT COUNT(*) n, SUM(dups) d FROM (SELECT content_hash, COUNT(*) - 1 AS dups FROM raw_artifacts WHERE workspace_id = ? GROUP BY content_hash)');
    const obs = one("SELECT COUNT(*) n, SUM(raw_artifact_id IS NOT NULL OR source_url IS NOT NULL) ev, SUM(validation_status='rejected') rej, SUM(validation_status='validated') val FROM market_observations WHERE workspace_id = ?");
    const ins = one('SELECT COUNT(*) n, AVG(confidence_score) avg, SUM(confidence_score < 0.4) lo, SUM(confidence_score >= 0.4 AND confidence_score < 0.7) mid, SUM(confidence_score >= 0.7) hi FROM insights WHERE workspace_id = ?');
    const usage = one('SELECT COALESCE(SUM(tokens_in),0) ti, COALESCE(SUM(tokens_out),0) tt, COALESCE(SUM(cost_usd),0) c FROM llm_usage WHERE workspace_id = ?');
    const fresh = one('SELECT MAX(captured_at) last FROM raw_artifacts WHERE workspace_id = ?');
    const rate = (a: unknown, b: unknown) => (Number(b) ? Number(a || 0) / Number(b) : null);
    return {
      crawlSuccessRate: rate(runs.ok, runs.n),
      extractionSuccessRate: rate(proc.ok, proc.n),
      avgProcessingLatencyMs: proc.ms === null ? null : Math.round(Number(proc.ms)),
      artifacts: Number(arts.n || 0),
      duplicateArtifactRate: rate(arts.d, Number(arts.n || 0) + Number(arts.d || 0)),
      observations: Number(obs.n || 0),
      evidenceAttachmentRate: rate(obs.ev, obs.n),
      validatedObservations: Number(obs.val || 0),
      rejectedObservations: Number(obs.rej || 0),
      insights: Number(ins.n || 0),
      insightConfidence: { average: ins.avg === null ? null : Number(Number(ins.avg).toFixed(3)), low: Number(ins.lo || 0), medium: Number(ins.mid || 0), high: Number(ins.hi || 0) },
      llm: { tokensIn: Number(usage.ti), tokensOut: Number(usage.tt), estimatedCostUsd: Number(Number(usage.c).toFixed(4)) },
      lastCapturedAt: (fresh.last as string) ?? null,
      jobs: this.jobStats(workspaceId),
    };
  }
}
