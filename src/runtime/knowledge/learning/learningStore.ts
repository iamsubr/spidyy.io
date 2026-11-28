// Storage C — human-validated learning data, separate from market memory and from any model
// weights. Flow: feedback → candidate example → human approval → versioned dataset (JSONL in the
// artifact store) → evaluation runs. Nothing here trains a model automatically.
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { datasetKey, sha256, type ArtifactStore } from '../storage/artifactStore';
import { j, nowIso, NotFoundError, ForbiddenError, pj, type Row } from '../repo/common';

export type TargetType = 'observation' | 'insight' | 'entity_match' | 'pain_point' | 'extraction';
export type Verdict = 'correct' | 'incorrect' | 'uncertain';
export type Task = 'signal_classification' | 'entity_resolution' | 'pain_point_classification' | 'insight_quality' | 'extraction';

export interface Feedback {
  id: string;
  workspaceId: string;
  targetType: TargetType;
  targetId: string;
  verdict: Verdict;
  correction: Record<string, unknown> | null;
  snapshot: Record<string, unknown>;
  reviewer: string;
  note: string | null;
  createdAt: string;
}
export interface LearningExample {
  id: string;
  workspaceId: string;
  task: Task;
  input: Record<string, unknown>;
  expectedOutput: Record<string, unknown>;
  sourceFeedbackId: string | null;
  status: 'candidate' | 'approved' | 'rejected';
  approvedBy: string | null;
  containsPrivateData: boolean;
  createdAt: string;
}
export interface Dataset {
  id: string;
  workspaceId: string;
  name: string;
  version: number;
  task: Task;
  exampleCount: number;
  storageKey: string;
  sha256: string;
  purpose: 'evaluation' | 'training';
  createdBy: string;
  createdAt: string;
}

const toFb = (r: Row): Feedback => ({ id: r.id as string, workspaceId: r.workspace_id as string, targetType: r.target_type as TargetType, targetId: r.target_id as string, verdict: r.verdict as Verdict, correction: pj(r.correction, null), snapshot: pj(r.snapshot, {}), reviewer: r.reviewer as string, note: (r.note as string) ?? null, createdAt: r.created_at as string });
const toEx = (r: Row): LearningExample => ({ id: r.id as string, workspaceId: r.workspace_id as string, task: r.task as Task, input: pj(r.input, {}), expectedOutput: pj(r.expected_output, {}), sourceFeedbackId: (r.source_feedback_id as string) ?? null, status: r.status as LearningExample['status'], approvedBy: (r.approved_by as string) ?? null, containsPrivateData: !!r.contains_private_data, createdAt: r.created_at as string });
const toDs = (r: Row): Dataset => ({ id: r.id as string, workspaceId: r.workspace_id as string, name: r.name as string, version: Number(r.version), task: r.task as Task, exampleCount: Number(r.example_count), storageKey: r.storage_key as string, sha256: r.sha256 as string, purpose: r.purpose as Dataset['purpose'], createdBy: r.created_by as string, createdAt: r.created_at as string });

/** Maps a judged target to the learning task + the (input, model output) pair it teaches. */
export function exampleFrom(targetType: TargetType, snapshot: Record<string, unknown>): { task: Task; input: Record<string, unknown>; output: Record<string, unknown> } | null {
  if (targetType === 'observation') {
    const pain = snapshot.attribute === 'pain_point';
    return {
      task: pain ? 'pain_point_classification' : 'signal_classification',
      input: { text: snapshot.quote ?? '', url: snapshot.sourceUrl ?? null, entity: snapshot.entityName ?? null },
      output: pain ? { painPoint: snapshot.newValue } : { eventType: snapshot.eventType, attribute: snapshot.attribute, value: snapshot.newValue },
    };
  }
  if (targetType === 'entity_match') return { task: 'entity_resolution', input: { mention: snapshot.mention, candidate: snapshot.candidate }, output: { sameEntity: snapshot.sameEntity ?? true } };
  if (targetType === 'insight') return { task: 'insight_quality', input: { title: snapshot.title, facts: snapshot.observedFacts, interpretation: snapshot.interpretation }, output: { acceptable: true } };
  if (targetType === 'pain_point') return { task: 'pain_point_classification', input: { text: snapshot.text ?? '' }, output: { painPoint: snapshot.label } };
  return null;
}

export class LearningStore {
  constructor(private db: DatabaseSync, private store: ArtifactStore) {}

  /**
   * Records a human judgement. `correct` → the output becomes the expected answer; `incorrect` +
   * correction → the correction becomes the expected answer; `uncertain` → no example.
   */
  submitFeedback(workspaceId: string, f: { targetType: TargetType; targetId: string; verdict: Verdict; correction?: Record<string, unknown> | null; snapshot: Record<string, unknown>; reviewer: string; note?: string; containsPrivateData?: boolean }): { feedback: Feedback; example: LearningExample | null } {
    const id = newId('fb');
    this.db.prepare('INSERT INTO feedback (id, workspace_id, target_type, target_id, verdict, correction, snapshot, reviewer, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      id, workspaceId, f.targetType, f.targetId, f.verdict, f.correction ? j(f.correction) : null, j(f.snapshot), f.reviewer, f.note ?? null, nowIso());
    let example: LearningExample | null = null;
    const ex = exampleFrom(f.targetType, f.snapshot);
    if (ex && f.verdict !== 'uncertain' && (f.verdict === 'correct' || f.correction)) {
      const expected = f.verdict === 'correct' ? ex.output : { ...ex.output, ...f.correction };
      const exId = newId('lex');
      this.db.prepare('INSERT INTO learning_examples (id, workspace_id, task, input, expected_output, source_feedback_id, status, contains_private_data, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
        exId, workspaceId, ex.task, j(ex.input), j(expected), id, 'candidate', f.containsPrivateData === false ? 0 : 1, nowIso());
      example = this.getExample(workspaceId, exId);
    }
    return { feedback: this.getFeedback(workspaceId, id), example };
  }

  getFeedback(workspaceId: string, id: string): Feedback {
    const r = this.db.prepare('SELECT * FROM feedback WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('feedback not found');
    return toFb(r);
  }
  listFeedback(workspaceId: string, f: { targetType?: string; targetId?: string; limit?: number } = {}): Feedback[] {
    const where = ['workspace_id = ?'];
    const a: (string | number)[] = [workspaceId];
    if (f.targetType) (where.push('target_type = ?'), a.push(f.targetType));
    if (f.targetId) (where.push('target_id = ?'), a.push(f.targetId));
    a.push(f.limit ?? 200);
    return (this.db.prepare(`SELECT * FROM feedback WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...a) as Row[]).map(toFb);
  }

  getExample(workspaceId: string, id: string): LearningExample {
    const r = this.db.prepare('SELECT * FROM learning_examples WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('learning example not found');
    return toEx(r);
  }
  listExamples(workspaceId: string, f: { task?: string; status?: string } = {}): LearningExample[] {
    const where = ['workspace_id = ?'];
    const a: string[] = [workspaceId];
    if (f.task) (where.push('task = ?'), a.push(f.task));
    if (f.status) (where.push('status = ?'), a.push(f.status));
    return (this.db.prepare(`SELECT * FROM learning_examples WHERE ${where.join(' AND ')} ORDER BY created_at`).all(...a) as Row[]).map(toEx);
  }
  /** Human validation gate: only approved examples can enter datasets. */
  validateExample(workspaceId: string, id: string, approve: boolean, reviewer: string): LearningExample {
    this.getExample(workspaceId, id);
    this.db.prepare('UPDATE learning_examples SET status = ?, approved_by = ?, approved_at = ? WHERE workspace_id = ? AND id = ?').run(approve ? 'approved' : 'rejected', reviewer, nowIso(), workspaceId, id);
    return this.getExample(workspaceId, id);
  }

  /**
   * Freezes approved examples into the next dataset version and writes the JSONL export.
   * Training datasets require the workspace's explicit consent to export its data for training.
   */
  async createDataset(workspaceId: string, d: { name: string; task: Task; purpose: 'evaluation' | 'training'; createdBy: string; trainingExportAllowed: boolean }): Promise<Dataset> {
    if (d.purpose === 'training' && !d.trainingExportAllowed) throw new ForbiddenError('This workspace has not authorised exporting its data for model training.');
    const examples = this.listExamples(workspaceId, { task: d.task, status: 'approved' });
    if (!examples.length) throw new Error(`no approved examples for task ${d.task}`);
    const prev = this.db.prepare('SELECT MAX(version) AS v FROM datasets WHERE workspace_id = ? AND name = ?').get(workspaceId, d.name) as Row;
    const version = Number(prev.v ?? 0) + 1;
    const jsonl = examples.map((e) => JSON.stringify(d.purpose === 'training'
      ? { messages: [{ role: 'system', content: `Spidyy task: ${e.task}` }, { role: 'user', content: JSON.stringify(e.input) }, { role: 'assistant', content: JSON.stringify(e.expectedOutput) }], example_id: e.id }
      : { example_id: e.id, task: e.task, input: e.input, expected_output: e.expectedOutput })).join('\n') + '\n';
    const key = datasetKey(workspaceId, d.name, version);
    const body = Buffer.from(jsonl);
    await this.store.put(key, body, 'application/jsonl');
    const id = newId('ds');
    this.db.prepare('INSERT INTO datasets (id, workspace_id, name, version, task, example_count, storage_key, sha256, purpose, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, workspaceId, d.name, version, d.task, examples.length, key, sha256(body), d.purpose, d.createdBy, nowIso());
    const link = this.db.prepare('INSERT INTO dataset_examples (dataset_id, example_id) VALUES (?,?)');
    for (const e of examples) link.run(id, e.id);
    return this.getDataset(workspaceId, id);
  }
  getDataset(workspaceId: string, id: string): Dataset {
    const r = this.db.prepare('SELECT * FROM datasets WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('dataset not found');
    return toDs(r);
  }
  listDatasets(workspaceId: string): Dataset[] {
    return (this.db.prepare('SELECT * FROM datasets WHERE workspace_id = ? ORDER BY name, version').all(workspaceId) as Row[]).map(toDs);
  }
  async exportJsonl(workspaceId: string, id: string): Promise<Buffer> {
    const ds = this.getDataset(workspaceId, id);
    const body = await this.store.get(ds.storageKey);
    if (sha256(body) !== ds.sha256) throw new Error('dataset export checksum mismatch');
    return body;
  }
  datasetExamples(workspaceId: string, id: string): LearningExample[] {
    this.getDataset(workspaceId, id);
    return (this.db.prepare('SELECT e.* FROM learning_examples e JOIN dataset_examples d ON d.example_id = e.id WHERE d.dataset_id = ? AND e.workspace_id = ?').all(id, workspaceId) as Row[]).map(toEx);
  }

  /** Scores a system against a frozen dataset; results are stored for model/prompt comparison. */
  async evaluate(workspaceId: string, datasetId: string, sut: { name: string; run: (task: Task, input: Record<string, unknown>) => Promise<Record<string, unknown>> }) {
    const examples = this.datasetExamples(workspaceId, datasetId);
    const results: { exampleId: string; expected: Record<string, unknown>; actual: Record<string, unknown> | null; pass: boolean; error?: string }[] = [];
    for (const e of examples) {
      try {
        const actual = await sut.run(e.task, e.input);
        results.push({ exampleId: e.id, expected: e.expectedOutput, actual, pass: matches(e.expectedOutput, actual) });
      } catch (err) {
        results.push({ exampleId: e.id, expected: e.expectedOutput, actual: null, pass: false, error: (err as Error).message });
      }
    }
    const passed = results.filter((r) => r.pass).length;
    const id = newId('eval');
    const accuracy = examples.length ? passed / examples.length : 0;
    this.db.prepare('INSERT INTO evaluation_runs (id, workspace_id, dataset_id, system_under_test, total, passed, accuracy, results, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, workspaceId, datasetId, sut.name, examples.length, passed, accuracy, j(results), nowIso());
    return { id, datasetId, systemUnderTest: sut.name, total: examples.length, passed, accuracy: Number(accuracy.toFixed(4)), results };
  }
  evaluationRuns(workspaceId: string, datasetId?: string) {
    const rows = (datasetId
      ? this.db.prepare('SELECT * FROM evaluation_runs WHERE workspace_id = ? AND dataset_id = ? ORDER BY created_at').all(workspaceId, datasetId)
      : this.db.prepare('SELECT * FROM evaluation_runs WHERE workspace_id = ? ORDER BY created_at').all(workspaceId)) as Row[];
    return rows.map((r) => ({ id: r.id as string, datasetId: r.dataset_id as string, systemUnderTest: r.system_under_test as string, total: Number(r.total), passed: Number(r.passed), accuracy: Number(r.accuracy), createdAt: r.created_at as string }));
  }
}

/** Expected keys must match (case-insensitive for strings); extra keys in `actual` are ignored. */
export function matches(expected: Record<string, unknown>, actual: Record<string, unknown> | null): boolean {
  if (!actual) return false;
  return Object.entries(expected).every(([k, v]) => {
    const a = actual[k];
    if (typeof v === 'string' && typeof a === 'string') return v.trim().toLowerCase() === a.trim().toLowerCase();
    return JSON.stringify(v) === JSON.stringify(a);
  });
}
