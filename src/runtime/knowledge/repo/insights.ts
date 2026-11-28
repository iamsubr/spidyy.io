// Evidence-backed insights. Facts, interpretation, hypotheses and recommendations are stored in
// separate fields so an interpretation can never masquerade as an observed fact; every fact
// carries the observation ids that support it, mirrored in insight_evidence.
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { j, nowIso, NotFoundError, pj, type Row } from './common';

export interface Fact {
  text: string;
  observationIds: string[];
}
export interface InsightInput {
  kind: string;
  title: string;
  scope: Record<string, unknown>;
  observedFacts: Fact[];
  interpretation: string | null;
  hypotheses: string[];
  recommendations: string[];
  limitations: string[];
  confidenceScore: number;
  confidenceBreakdown: Record<string, unknown>;
  comparisonPeriod: { current: { from: string; to: string }; previous?: { from: string; to: string } } | null;
  generator: string;
  promptVersion?: string | null;
  contradictingObservationIds?: string[];
}
export interface Insight extends InsightInput {
  id: string;
  workspaceId: string;
  status: 'draft' | 'published' | 'rejected';
  createdAt: string;
  evidence: { observationId: string; role: string }[];
}

export class InsightRepo {
  constructor(private db: DatabaseSync) {}

  create(workspaceId: string, i: InsightInput): Insight {
    const supportIds = [...new Set(i.observedFacts.flatMap((f) => f.observationIds))];
    if (!supportIds.length) throw new Error('an insight needs at least one supporting observation');
    // every referenced observation must exist in this workspace
    const found = this.db.prepare(`SELECT COUNT(*) AS n FROM market_observations WHERE workspace_id = ? AND id IN (${supportIds.map(() => '?').join(',')})`).get(workspaceId, ...supportIds) as Row;
    if (Number(found.n) !== supportIds.length) throw new Error('insight references observations outside this workspace');
    const id = newId('ins');
    this.db.prepare(`INSERT INTO insights (id, workspace_id, kind, title, scope, observed_facts, interpretation, hypotheses, recommendations, limitations, confidence_score, confidence_breakdown, comparison_period, status, generator, prompt_version, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`).run(id, workspaceId, i.kind, i.title, j(i.scope), j(i.observedFacts), i.interpretation, j(i.hypotheses), j(i.recommendations), j(i.limitations),
      i.confidenceScore, j(i.confidenceBreakdown), i.comparisonPeriod ? j(i.comparisonPeriod) : null, i.generator, i.promptVersion ?? null, nowIso());
    const ins = this.db.prepare('INSERT OR IGNORE INTO insight_evidence (insight_id, observation_id, workspace_id, role) VALUES (?,?,?,?)');
    for (const o of supportIds) ins.run(id, o, workspaceId, 'support');
    // Evidence that conflicts with other evidence is flagged even when it is also cited as a fact.
    const flag = this.db.prepare(`INSERT INTO insight_evidence (insight_id, observation_id, workspace_id, role) VALUES (?,?,?,'contradict')
      ON CONFLICT (insight_id, observation_id) DO UPDATE SET role = 'contradict'`);
    for (const o of i.contradictingObservationIds ?? []) flag.run(id, o, workspaceId);
    this.db.prepare('INSERT INTO knowledge_fts (workspace_id, kind, ref_id, title, body) VALUES (?,?,?,?,?)').run(workspaceId, 'insight', id, i.title, i.observedFacts.map((f) => f.text).join(' '));
    return this.get(workspaceId, id);
  }

  get(workspaceId: string, id: string): Insight {
    const r = this.db.prepare('SELECT * FROM insights WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('insight not found');
    const ev = this.db.prepare('SELECT observation_id, role FROM insight_evidence WHERE workspace_id = ? AND insight_id = ?').all(workspaceId, id) as Row[];
    return {
      id, workspaceId, kind: r.kind as string, title: r.title as string, scope: pj(r.scope, {}), observedFacts: pj(r.observed_facts, []), interpretation: (r.interpretation as string) ?? null,
      hypotheses: pj(r.hypotheses, []), recommendations: pj(r.recommendations, []), limitations: pj(r.limitations, []), confidenceScore: Number(r.confidence_score),
      confidenceBreakdown: pj(r.confidence_breakdown, {}), comparisonPeriod: pj(r.comparison_period, null), generator: r.generator as string, promptVersion: (r.prompt_version as string) ?? null,
      status: r.status as Insight['status'], createdAt: r.created_at as string, evidence: ev.map((e) => ({ observationId: e.observation_id as string, role: e.role as string })),
    };
  }

  list(workspaceId: string, opts: { kind?: string; limit?: number } = {}): Insight[] {
    const rows = (opts.kind
      ? this.db.prepare('SELECT id FROM insights WHERE workspace_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, opts.kind, opts.limit ?? 50)
      : this.db.prepare('SELECT id FROM insights WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?').all(workspaceId, opts.limit ?? 50)) as Row[];
    return rows.map((r) => this.get(workspaceId, r.id as string));
  }

  setStatus(workspaceId: string, id: string, status: Insight['status']) {
    this.get(workspaceId, id);
    this.db.prepare('UPDATE insights SET status = ? WHERE workspace_id = ? AND id = ?').run(status, workspaceId, id);
  }
}
