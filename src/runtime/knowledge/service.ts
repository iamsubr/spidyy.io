// Composition root of the Market Knowledge & Learning Engine. Owns the three stores:
//   A. raw evidence    → ArtifactStore (local filesystem or S3-compatible)
//   B. market knowledge → knowledge.db (SMKB)
//   C. learning data    → learning.db (+ JSONL dataset exports in the artifact store)
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelProvider } from '../intelligence/providers/provider';
import { migrate, openDatabase } from './db/migrate';
import { KNOWLEDGE_MIGRATIONS } from './db/migrations';
import { LEARNING_MIGRATIONS } from './db/learningMigrations';
import { LocalArtifactStore, S3ArtifactStore, type ArtifactStore } from './storage/artifactStore';
import type { KnowledgeConfig } from './config';
import { WorkspaceRepo } from './repo/workspaces';
import { SourceRepo } from './repo/sources';
import { EntityRepo } from './repo/entities';
import { ObservationRepo } from './repo/observations';
import { InsightRepo } from './repo/insights';
import { OpsRepo } from './repo/ops';
import { IngestionPipeline, JobWorker } from './ingest/pipeline';
import { RuleExtractor, classifyPainPoints, PAIN_POINTS } from './cognitive/ruleExtractor';
import { callStructured } from './cognitive/structured';
import { wrapUntrusted } from '../security/untrusted';
import { z } from 'zod';

const PAIN_POINT_LABELS = PAIN_POINTS.map((p) => p.label);
import { LlmExtractor } from './cognitive/llmExtractor';
import { Analyst } from './cognitive/analysis';
import { InsightEngine } from './cognitive/insights';
import { Reports } from './cognitive/reports';
import { LearningStore, type TargetType, type Verdict, type Task } from './learning/learningStore';
import type { Extractor } from './cognitive/types';
import { tx } from './db/migrate';
import type { Row } from './repo/common';

export const LOCAL_WORKSPACE_ID = 'ws_local';

export class KnowledgeService {
  readonly db: DatabaseSync;
  readonly learningDb: DatabaseSync;
  readonly store: ArtifactStore;
  readonly workspaces: WorkspaceRepo;
  readonly sources: SourceRepo;
  readonly entities: EntityRepo;
  readonly observations: ObservationRepo;
  readonly insightsRepo: InsightRepo;
  readonly ops: OpsRepo;
  readonly pipeline: IngestionPipeline;
  readonly analyst: Analyst;
  insights: InsightEngine;
  reports: Reports;
  readonly learning: LearningStore;
  readonly worker: JobWorker;
  readonly migrations: { knowledge: number; learning: number };

  private provider: ModelProvider | null;

  constructor(readonly config: KnowledgeConfig, provider: ModelProvider | null = null, store?: ArtifactStore) {
    this.provider = provider;
    fs.mkdirSync(config.dataDir, { recursive: true });
    this.db = openDatabase(path.join(config.dataDir, 'knowledge.db'));
    this.learningDb = openDatabase(path.join(config.dataDir, 'learning.db'));
    this.migrations = { knowledge: migrate(this.db, KNOWLEDGE_MIGRATIONS).current, learning: migrate(this.learningDb, LEARNING_MIGRATIONS).current };
    this.store = store ?? (config.artifactStore === 's3' ? new S3ArtifactStore(config.s3!) : new LocalArtifactStore(path.join(config.dataDir, 'objects')));
    this.workspaces = new WorkspaceRepo(this.db);
    this.sources = new SourceRepo(this.db);
    this.entities = new EntityRepo(this.db);
    this.observations = new ObservationRepo(this.db);
    this.insightsRepo = new InsightRepo(this.db);
    this.ops = new OpsRepo(this.db);
    const extractors = new Map<string, Extractor>([['rule', new RuleExtractor()]]);
    this.pipeline = new IngestionPipeline(this.db, this.store, this.sources, this.entities, this.observations, this.ops, extractors, 'rule', config.maxArtifactBytes);
    this.analyst = new Analyst(this.db, this.observations);
    this.insights = new InsightEngine(this.observations, this.entities, this.insightsRepo, this.analyst, this.ops, provider);
    this.reports = new Reports(this.observations, this.entities, this.analyst, this.insights);
    this.learning = new LearningStore(this.learningDb, this.store);
    if (provider) this.pipeline.setExtractor('llm', new LlmExtractor(provider));
    this.worker = new JobWorker(this.ops, {
      process_artifact: (ws, p) => this.pipeline.process(ws, String(p.artifactId), String(p.extractor || 'rule')),
    });
  }

  /** Swap the reasoning model (e.g. after the user changes provider) without rebuilding stores. */
  setProvider(provider: ModelProvider | null) {
    this.provider = provider;
    this.insights = new InsightEngine(this.observations, this.entities, this.insightsRepo, this.analyst, this.ops, provider);
    this.reports = new Reports(this.observations, this.entities, this.analyst, this.insights);
    if (provider) this.pipeline.setExtractor('llm', new LlmExtractor(provider));
  }

  start() {
    this.worker.start();
  }

  close() {
    this.worker.stop();
    this.db.close();
    this.learningDb.close();
  }

  health() {
    const ok = (db: DatabaseSync) => {
      try {
        return (db.prepare('SELECT 1 AS ok').get() as Row).ok === 1;
      } catch {
        return false;
      }
    };
    return { status: ok(this.db) && ok(this.learningDb) ? 'ok' : 'degraded', knowledgeDb: ok(this.db), learningDb: ok(this.learningDb), schema: this.migrations, artifactStore: this.store.kind };
  }

  // ---------------- feedback → memory + learning ----------------

  /**
   * Applies a human judgement: the target's validation state is updated in market memory, a
   * human correction is recorded as a new superseding observation (history preserved), and a
   * candidate learning example is created in the separate learning store.
   */
  submitFeedback(workspaceId: string, f: { targetType: TargetType; targetId: string; verdict: Verdict; correction?: Record<string, unknown> | null; reviewer: string; note?: string }) {
    let snapshot: Record<string, unknown> = {};
    let correctedObservationId: string | null = null;
    if (f.targetType === 'observation') {
      const o = this.observations.get(workspaceId, f.targetId);
      snapshot = { ...o, entityName: this.entities.get(workspaceId, o.entityId).name };
      tx(this.db, () => {
        if (f.verdict === 'correct') this.observations.setValidation(workspaceId, o.id, 'validated');
        if (f.verdict === 'incorrect') {
          this.observations.setValidation(workspaceId, o.id, 'rejected');
          const c = f.correction ?? {};
          const newValue = c.value ?? c.painPoint;
          if (newValue !== undefined) {
            const r = this.observations.record(workspaceId, {
              entityId: o.entityId, sourceId: o.sourceId, rawArtifactId: o.rawArtifactId, eventType: String(c.eventType ?? o.eventType), attribute: String(c.attribute ?? o.attribute),
              value: newValue, unit: o.unit, quote: o.quote, sourceUrl: o.sourceUrl, sourcePublishedAt: o.sourcePublishedAt, observedAt: o.observedAt, capturedAt: o.capturedAt,
              confidence: 1, extractionModel: null, extractionVersion: `human:${f.reviewer}`, supersedesId: o.id, metadata: { correctedFrom: o.id },
            });
            this.observations.setValidation(workspaceId, r.observation.id, 'validated');
            correctedObservationId = r.observation.id;
          }
        }
      });
    } else if (f.targetType === 'insight') {
      const i = this.insightsRepo.get(workspaceId, f.targetId);
      snapshot = { title: i.title, observedFacts: i.observedFacts, interpretation: i.interpretation };
      if (f.verdict === 'incorrect') this.insightsRepo.setStatus(workspaceId, i.id, 'rejected');
      if (f.verdict === 'correct') this.insightsRepo.setStatus(workspaceId, i.id, 'published');
    } else if (f.targetType === 'entity_match') {
      snapshot = { ...(f.correction ?? {}) };
      const keep = f.correction?.mergeInto as string | undefined;
      if (f.verdict === 'incorrect' && keep) this.entities.merge(workspaceId, keep, f.targetId);
      snapshot.mention = snapshot.mention ?? this.entities.get(workspaceId, keep ?? f.targetId).name;
      snapshot.sameEntity = f.verdict === 'correct';
    }
    const res = this.learning.submitFeedback(workspaceId, { ...f, snapshot });
    this.ops.audit(workspaceId, f.reviewer, 'feedback', `${f.targetType}:${f.targetId}`, { verdict: f.verdict });
    return { ...res, correctedObservationId };
  }

  /** Built-in systems that evaluation runs can score (more can be registered by callers). */
  systemUnderTest(name: string): { name: string; run: (task: Task, input: Record<string, unknown>) => Promise<Record<string, unknown>> } {
    if (name === 'rule') {
      const rx = new RuleExtractor();
      return {
        name: `rule@${rx.version}`,
        run: async (task, input) => {
          const text = String(input.text ?? '');
          if (task === 'pain_point_classification') return { painPoint: classifyPainPoints(text)[0] ?? null };
          if (task === 'signal_classification') return classifyPainPoints(text).length ? { eventType: 'complaint', attribute: 'pain_point', value: classifyPainPoints(text)[0] } : { eventType: 'mention', attribute: 'mention' };
          throw new Error(`rule system cannot evaluate task ${task}`);
        },
      };
    }
    if (name === 'llm') {
      const provider = this.provider;
      if (!provider) throw new Error('no AI model configured for the "llm" system');
      const labels = PAIN_POINT_LABELS;
      const schema = z.object({ painPoint: z.string().nullable(), eventType: z.enum(['complaint', 'mention', 'review', 'other']) });
      return {
        name: `llm:${provider.model}@classify-v1`,
        run: async (task, input) => {
          const { data } = await callStructured(provider, { system: `Classify a customer text. painPoint must be one of: ${labels.join('; ')}; or null if none applies.`, user: wrapUntrusted('text', String(input.text ?? '')), schema, description: 'Submit the classification.' });
          if (task === 'pain_point_classification') return { painPoint: data.painPoint };
          return data.painPoint ? { eventType: 'complaint', attribute: 'pain_point', value: data.painPoint } : { eventType: data.eventType, attribute: 'mention' };
        },
      };
    }
    throw new Error(`unknown system "${name}"`);
  }

  // ---------------- retention & deletion ----------------

  /** Deletes raw evidence older than the workspace retention window (observations keep provenance metadata). */
  async applyRetention(workspaceId: string) {
    const ws = this.workspaces.get(workspaceId);
    if (!ws.retentionDays) return { deletedArtifacts: 0 };
    const cutoff = new Date(Date.now() - ws.retentionDays * 86400000).toISOString();
    const old = this.db.prepare('SELECT id, storage_key FROM raw_artifacts WHERE workspace_id = ? AND captured_at < ?').all(workspaceId, cutoff) as Row[];
    for (const a of old) {
      const shared = this.db.prepare('SELECT COUNT(*) AS n FROM raw_artifacts WHERE storage_key = ? AND id <> ?').get(a.storage_key as string, a.id as string) as Row;
      if (!Number(shared.n)) await this.store.delete(a.storage_key as string);
      this.db.prepare('DELETE FROM raw_artifacts WHERE workspace_id = ? AND id = ?').run(workspaceId, a.id as string);
      this.db.prepare("DELETE FROM knowledge_fts WHERE workspace_id = ? AND kind = 'artifact' AND ref_id = ?").run(workspaceId, a.id as string);
    }
    this.ops.audit(workspaceId, 'system', 'retention.purge', undefined, { cutoff, deletedArtifacts: old.length });
    return { deletedArtifacts: old.length, cutoff };
  }

  /** Full deletion of a workspace's data across all three stores. */
  async deleteWorkspace(workspaceId: string) {
    const keys = (this.db.prepare('SELECT storage_key FROM raw_artifacts WHERE workspace_id = ?').all(workspaceId) as Row[]).map((r) => r.storage_key as string);
    const dsKeys = this.learning.listDatasets(workspaceId).map((d) => d.storageKey);
    for (const k of [...keys, ...dsKeys]) await this.store.delete(k).catch(() => undefined);
    for (const t of ['feedback', 'learning_examples', 'datasets', 'evaluation_runs']) this.learningDb.prepare(`DELETE FROM ${t} WHERE workspace_id = ?`).run(workspaceId);
    this.db.prepare('DELETE FROM knowledge_fts WHERE workspace_id = ?').run(workspaceId);
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId); // cascades through the SMKB
    this.ops.audit(null, 'system', 'workspace.deleted', workspaceId);
  }
}
