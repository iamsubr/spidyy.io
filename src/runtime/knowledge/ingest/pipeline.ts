// Ingestion pipeline: capture → source → crawl run → raw artifact (Storage A) → dedupe →
// processing (extractor) → entity resolution → append-only observations (Storage B).
// Idempotent at every step and safe to retry; reprocessing with a newer extractor version keeps
// the original artifact and older observations (marked superseded) for full processing history.
import type { DatabaseSync } from 'node:sqlite';
import { parseHtml } from '../../crawler/adapters/document';
import { artifactKey, sha256, type ArtifactStore } from '../storage/artifactStore';
import type { SourceRepo, SourceKind, RawArtifact } from '../repo/sources';
import type { EntityRepo, MarketEntity } from '../repo/entities';
import type { ObservationRepo } from '../repo/observations';
import type { OpsRepo } from '../repo/ops';
import { tx } from '../db/migrate';
import type { CapturedItem, ExtractionInput, Extractor, Signal } from '../cognitive/types';
import { logger } from '../../util/log';

export interface Capture {
  url: string;
  html?: string;
  text?: string;
  title?: string;
  capturedAt?: string;
  publishedAt?: string;
  method: string; // spidyy_tab | spidyy_fetch | api_push | manual
  sourceKind?: SourceKind;
  sourceName?: string;
  idempotencyKey?: string;
  hints?: { brand?: string; product?: string; category?: string };
  items?: CapturedItem[];
}

/** What is stored in Storage A: the original capture, byte-for-byte reproducible. */
interface Envelope {
  v: 1;
  url: string;
  title: string | null;
  html: string | null;
  text: string | null;
  items: CapturedItem[];
  hints: Capture['hints'];
  capturedAt: string;
  publishedAt: string | null;
}

export interface IngestResult {
  artifact: RawArtifact;
  duplicate: boolean;
  crawlRunId: string;
  jobId: string | null;
}

export interface ProcessResult {
  processingRunId: string;
  skipped: boolean;
  observations: number;
  newObservations: number;
  events: number;
}

const MAX_DEFAULT = 15 * 1024 * 1024;

export class IngestionPipeline {
  constructor(
    private db: DatabaseSync,
    private store: ArtifactStore,
    private sources: SourceRepo,
    private entities: EntityRepo,
    private obs: ObservationRepo,
    private ops: OpsRepo,
    private extractors: Map<string, Extractor>,
    private defaultExtractor = 'rule',
    private maxBytes = MAX_DEFAULT,
  ) {}

  setExtractor(name: string, e: Extractor) {
    this.extractors.set(name, e);
  }
  getExtractor(name: string): Extractor {
    const e = this.extractors.get(name);
    if (!e) throw new Error(`unknown extractor "${name}"`);
    return e;
  }

  /** Stores a capture as evidence and queues processing. Identical content is stored once. */
  async ingest(workspaceId: string, c: Capture, opts: { processNow?: boolean; extractor?: string } = {}): Promise<IngestResult & { process?: ProcessResult }> {
    const url = new URL(c.url).toString();
    const source = this.sources.upsert(workspaceId, { kind: c.sourceKind ?? 'website', name: c.sourceName, baseUrl: url });
    const { run, reused } = this.sources.startRun(workspaceId, { sourceId: source.id, method: c.method, idempotencyKey: c.idempotencyKey });
    try {
      let text = c.text ?? null;
      let title = c.title ?? null;
      if (c.html && !text) {
        const parsed = parseHtml(c.html, url);
        text = parsed.text;
        title = title ?? parsed.title ?? null;
      }
      const envelope: Envelope = { v: 1, url, title, html: c.html ?? null, text, items: c.items ?? [], hints: c.hints ?? {}, capturedAt: c.capturedAt ?? new Date().toISOString(), publishedAt: c.publishedAt ?? null };
      // Content hash ignores capture time so the same page content dedupes across crawls.
      const contentHash = sha256(JSON.stringify({ url, html: envelope.html, text: envelope.text, items: envelope.items, hints: envelope.hints }));
      const existing = this.sources.findArtifact(workspaceId, url, contentHash);
      if (existing) {
        this.sources.markSeen(workspaceId, existing.id, envelope.capturedAt);
        this.sources.finishRun(workspaceId, run.id, 'succeeded', undefined, { duplicate: true, artifactId: existing.id });
        this.ops.audit(workspaceId, c.method, 'ingest.duplicate', existing.id, { url });
        return { artifact: this.sources.getArtifact(workspaceId, existing.id), duplicate: true, crawlRunId: run.id, jobId: null };
      }
      const body = Buffer.from(JSON.stringify(envelope));
      if (body.byteLength > this.maxBytes) throw new Error(`capture too large (${body.byteLength} bytes)`);
      const key = artifactKey(workspaceId, contentHash, 'json');
      await this.store.put(key, body, 'application/json');
      const artifact = this.sources.insertArtifact({
        workspaceId, sourceId: source.id, crawlRunId: run.id, url, contentHash, storageKey: key, contentType: 'application/vnd.spidyy.capture+json', byteSize: body.byteLength,
        title, textExcerpt: (text ?? '').slice(0, 4000), collectionMethod: c.method, capturedAt: envelope.capturedAt, sourcePublishedAt: envelope.publishedAt, metadata: { items: envelope.items.length, hints: envelope.hints, reusedRun: reused },
      });
      this.sources.finishRun(workspaceId, run.id, 'succeeded', undefined, { artifactId: artifact.id, bytes: body.byteLength });
      this.ops.audit(workspaceId, c.method, 'ingest.artifact', artifact.id, { url, bytes: body.byteLength });
      const extractor = opts.extractor ?? this.defaultExtractor;
      if (opts.processNow) return { artifact, duplicate: false, crawlRunId: run.id, jobId: null, process: await this.process(workspaceId, artifact.id, extractor) };
      const ex = this.getExtractor(extractor);
      const job = this.ops.enqueue(workspaceId, 'process_artifact', { artifactId: artifact.id, extractor }, { dedupeKey: `process:${artifact.id}:${ex.name}:${ex.version}` });
      return { artifact, duplicate: false, crawlRunId: run.id, jobId: job.id };
    } catch (e) {
      this.sources.finishRun(workspaceId, run.id, 'failed', (e as Error).message);
      throw e;
    }
  }

  async loadEnvelope(workspaceId: string, artifactId: string): Promise<{ artifact: RawArtifact; input: ExtractionInput }> {
    const artifact = this.sources.getArtifact(workspaceId, artifactId);
    const env = JSON.parse((await this.store.get(artifact.storageKey)).toString('utf8')) as Envelope;
    if (sha256(JSON.stringify({ url: env.url, html: env.html, text: env.text, items: env.items, hints: env.hints })) !== artifact.contentHash) throw new Error('artifact content hash mismatch (evidence modified?)');
    return { artifact, input: { url: env.url, title: env.title, html: env.html, text: env.text ?? '', capturedAt: env.capturedAt, publishedAt: env.publishedAt, hints: env.hints ?? {}, items: env.items ?? [] } };
  }

  /**
   * Runs an extractor over a stored artifact. Idempotent per (artifact, extractor, version): a
   * succeeded run is not repeated. A newer version supersedes older observations from the same
   * artifact without deleting them.
   */
  async process(workspaceId: string, artifactId: string, extractorName = this.defaultExtractor): Promise<ProcessResult> {
    const ex = this.getExtractor(extractorName);
    const prior = this.ops.findRun(workspaceId, artifactId, ex.name, ex.version);
    if (prior?.status === 'succeeded') return { processingRunId: prior.id, skipped: true, observations: prior.observationsCreated, newObservations: 0, events: 0 };
    const { artifact, input } = await this.loadEnvelope(workspaceId, artifactId);
    const run = this.ops.startRun(workspaceId, artifactId, ex.name, ex.version, ex.model, ex.promptVersion);
    try {
      const { signals, usage } = await ex.extract(input);
      if (usage) this.ops.recordUsage(workspaceId, { purpose: 'extraction', provider: ex.name, model: ex.model ?? ex.name, promptVersion: ex.promptVersion ?? undefined, ...usage });
      // Older observations from this artifact by other versions of the same extractor family.
      const older = this.db.prepare(`SELECT o.id, o.entity_id, o.attribute FROM market_observations o JOIN processing_runs p ON p.id = o.processing_run_id
        WHERE o.workspace_id = ? AND o.raw_artifact_id = ? AND p.extractor = ? AND p.extraction_version <> ? AND o.validation_status NOT IN ('superseded','rejected')`).all(workspaceId, artifactId, ex.name, ex.version) as { id: string; entity_id: string; attribute: string }[];
      let created = 0, total = 0, events = 0;
      tx(this.db, () => {
        for (const s of signals) {
          const entity = this.resolveEntity(workspaceId, s);
          const supersedes = older.find((o) => o.entity_id === entity.id && o.attribute === s.attribute);
          const observedAt = normaliseDate(s.observedAt) ?? artifact.sourcePublishedAt ?? artifact.capturedAt;
          const r = this.obs.record(workspaceId, {
            entityId: entity.id, sourceId: artifact.sourceId, rawArtifactId: artifact.id, processingRunId: run.id, eventType: s.eventType, attribute: s.attribute, value: s.value,
            unit: s.unit ?? null, quote: s.quote ?? null, sourceUrl: artifact.url, sourcePublishedAt: artifact.sourcePublishedAt, observedAt, capturedAt: artifact.capturedAt,
            confidence: s.confidence, extractionModel: ex.model, extractionVersion: `${ex.name}@${ex.version}`, supersedesId: supersedes?.id ?? null,
            metadata: { entityType: s.entity.type, extractor: ex.name },
          });
          if (supersedes) older.splice(older.indexOf(supersedes), 1);
          total++;
          if (r.created) created++;
          events += r.events.length;
          if (r.created && s.eventType === 'complaint' && typeof s.value === 'string') {
            const cat = s.entity.category ? this.entities.resolve(workspaceId, { type: 'category', name: s.entity.category }).entity.id : null;
            this.obs.linkPainPoint(workspaceId, s.value, cat, r.observation.id, observedAt);
          }
        }
        // Anything the new version no longer finds is superseded too (kept for history).
        for (const o of older) this.obs.setValidation(workspaceId, o.id, 'superseded');
      });
      this.ops.finishRun(run.id, 'succeeded', created, usage);
      this.ops.audit(workspaceId, 'pipeline', 'process.artifact', artifactId, { extractor: `${ex.name}@${ex.version}`, signals: signals.length, created });
      return { processingRunId: run.id, skipped: false, observations: total, newObservations: created, events };
    } catch (e) {
      this.ops.finishRun(run.id, 'failed', 0, {}, (e as Error).message);
      throw e;
    }
  }

  private resolveEntity(workspaceId: string, s: Signal): MarketEntity {
    const category = s.entity.category ? this.entities.resolve(workspaceId, { type: 'category', name: s.entity.category }).entity : null;
    if (s.entity.type === 'product') {
      const brand = s.entity.brand ? this.entities.resolve(workspaceId, { type: 'brand', name: s.entity.brand }).entity : null;
      return this.entities.resolve(workspaceId, { type: 'product', name: s.entity.name, parentId: brand?.id ?? null, attributes: { categoryId: category?.id } }).entity;
    }
    return this.entities.resolve(workspaceId, { type: s.entity.type, name: s.entity.name }).entity;
  }
}

function normaliseDate(s?: string): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Background worker: drains the job table with retries and exponential backoff. */
export class JobWorker {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  constructor(private ops: OpsRepo, private handlers: Record<string, (workspaceId: string, payload: Record<string, unknown>) => Promise<unknown>>, private intervalMs = 500) {}
  start() {
    this.ops.requeueStale();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** Processes ready jobs until none are left (also used directly in tests). */
  async drain(max = 1000) {
    let n = 0;
    while (n < max) {
      const job = this.ops.claim();
      if (!job) break;
      n++;
      try {
        const h = this.handlers[job.kind];
        if (!h) throw new Error(`no handler for job kind ${job.kind}`);
        await h(job.workspaceId, job.payload);
        this.ops.complete(job.id);
      } catch (e) {
        logger.warn('job failed', { id: job.id, kind: job.kind, attempt: job.attempts, error: String(e) });
        this.ops.fail(job, (e as Error).message);
      }
    }
    return n;
  }
  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.drain(20);
    } finally {
      this.busy = false;
    }
  }
}
