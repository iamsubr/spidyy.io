// Append-only market observations, derived events, pain points, contradictions and search.
// A new value never overwrites an older one: each observation stores the previous value it saw
// for the same (entity, attribute), so timelines and change detection come straight from history.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { newId } from '../../util/ids';
import { j, nowIso, NotFoundError, pj, type Row } from './common';
import { normalizeName } from './entities';
import { toArtifact, type RawArtifact } from './sources';

export type ValidationStatus = 'unvalidated' | 'validated' | 'rejected' | 'superseded';
export interface Observation {
  id: string;
  workspaceId: string;
  entityId: string;
  sourceId: string | null;
  rawArtifactId: string | null;
  processingRunId: string | null;
  eventType: string;
  attribute: string;
  previousValue: unknown;
  newValue: unknown;
  valueNumeric: number | null;
  unit: string | null;
  quote: string | null;
  sourceUrl: string | null;
  sourcePublishedAt: string | null;
  observedAt: string;
  capturedAt: string;
  confidenceScore: number;
  validationStatus: ValidationStatus;
  supersedesId: string | null;
  extractionModel: string | null;
  extractionVersion: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ObservationInput {
  entityId: string;
  sourceId?: string | null;
  rawArtifactId?: string | null;
  processingRunId?: string | null;
  eventType: string;
  attribute: string;
  value: unknown;
  unit?: string | null;
  quote?: string | null;
  sourceUrl?: string | null;
  sourcePublishedAt?: string | null;
  observedAt: string;
  capturedAt?: string;
  confidence: number;
  extractionModel?: string | null;
  extractionVersion: string;
  supersedesId?: string | null;
  metadata?: Record<string, unknown>;
  /** Override for idempotency, e.g. a client-supplied key. Defaults to content-derived key. */
  dedupeKey?: string;
}

const toObs = (r: Row): Observation => ({
  id: r.id as string, workspaceId: r.workspace_id as string, entityId: r.entity_id as string, sourceId: (r.source_id as string) ?? null,
  rawArtifactId: (r.raw_artifact_id as string) ?? null, processingRunId: (r.processing_run_id as string) ?? null, eventType: r.event_type as string,
  attribute: r.attribute as string, previousValue: pj(r.previous_value, null), newValue: pj(r.new_value, null), valueNumeric: r.value_numeric === null ? null : Number(r.value_numeric),
  unit: (r.unit as string) ?? null, quote: (r.quote as string) ?? null, sourceUrl: (r.source_url as string) ?? null, sourcePublishedAt: (r.source_published_at as string) ?? null,
  observedAt: r.observed_at as string, capturedAt: r.captured_at as string, confidenceScore: Number(r.confidence_score), validationStatus: r.validation_status as ValidationStatus,
  supersedesId: (r.supersedes_id as string) ?? null, extractionModel: (r.extraction_model as string) ?? null, extractionVersion: r.extraction_version as string, metadata: pj(r.metadata, {}), createdAt: r.created_at as string,
});

const valueText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
const numeric = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null);
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface RecordResult {
  observation: Observation;
  created: boolean;
  changed: boolean; // value differs from the previous observation for (entity, attribute)
  events: string[];
}

export class ObservationRepo {
  constructor(private db: DatabaseSync) {}

  /**
   * Idempotent: the same fact from the same artifact & extractor version maps to the same dedupe
   * key and is stored once. Different times/sources/versions always append a new row.
   */
  record(workspaceId: string, o: ObservationInput): RecordResult {
    const dedupeKey = o.dedupeKey ?? createHash('sha256').update([o.entityId, o.attribute, valueText(o.value), o.observedAt.slice(0, 10), o.rawArtifactId ?? o.sourceUrl ?? '', o.extractionVersion].join('\u0000')).digest('hex');
    const existing = this.db.prepare('SELECT * FROM market_observations WHERE workspace_id = ? AND dedupe_key = ?').get(workspaceId, dedupeKey) as Row | undefined;
    if (existing) return { observation: toObs(existing), created: false, changed: false, events: [] };
    // previous = the latest non-rejected observation for (entity, attribute) at or before this time
    const prev = this.db.prepare(`SELECT * FROM market_observations WHERE workspace_id = ? AND entity_id = ? AND attribute = ? AND observed_at <= ? AND validation_status NOT IN ('rejected','superseded')
      ORDER BY observed_at DESC, created_at DESC LIMIT 1`).get(workspaceId, o.entityId, o.attribute, o.observedAt) as Row | undefined;
    const previous = prev ? pj(prev.new_value, null) : null;
    const id = newId('obs');
    const now = nowIso();
    this.db.prepare(`INSERT INTO market_observations (id, workspace_id, entity_id, source_id, raw_artifact_id, processing_run_id, event_type, attribute, previous_value, new_value, value_numeric, unit, quote, source_url, source_published_at, observed_at, captured_at, confidence_score, validation_status, supersedes_id, extraction_model, extraction_version, dedupe_key, metadata, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'unvalidated',?,?,?,?,?,?)`).run(
      id, workspaceId, o.entityId, o.sourceId ?? null, o.rawArtifactId ?? null, o.processingRunId ?? null, o.eventType, o.attribute,
      prev ? (prev.new_value as string) : null, j(o.value), numeric(o.value), o.unit ?? null, o.quote ?? null, o.sourceUrl ?? null, o.sourcePublishedAt ?? null,
      o.observedAt, o.capturedAt ?? now, Math.max(0, Math.min(1, o.confidence)), o.supersedesId ?? null, o.extractionModel ?? null, o.extractionVersion, dedupeKey, j(o.metadata ?? {}), now);
    // 'rejected' is the more informative state (a human said it was wrong), so it is kept.
    if (o.supersedesId) this.db.prepare("UPDATE market_observations SET validation_status = 'superseded' WHERE workspace_id = ? AND id = ? AND validation_status <> 'rejected'").run(workspaceId, o.supersedesId);
    this.db.prepare('INSERT INTO knowledge_fts (workspace_id, kind, ref_id, title, body) VALUES (?,?,?,?,?)').run(workspaceId, 'observation', id, `${o.eventType} ${o.attribute}`, `${valueText(o.value)} ${o.quote ?? ''} ${o.sourceUrl ?? ''}`);
    const changed = !!prev && !sameValue(previous, o.value);
    const events = this.deriveEvents(workspaceId, id, o, prev ? previous : undefined);
    return { observation: this.get(workspaceId, id), created: true, changed, events };
  }

  /** Turns an observation into explicit market events (price changes, new listings, complaints…). */
  private deriveEvents(workspaceId: string, obsId: string, o: ObservationInput, previous: unknown): string[] {
    const out: { type: string; summary: string; magnitude: number | null }[] = [];
    const cur = numeric(o.value), prev = numeric(previous);
    if (o.attribute === 'price' && cur !== null && prev !== null && cur !== prev) {
      const pct = ((cur - prev) / prev) * 100;
      out.push({ type: cur < prev ? 'price_decrease' : 'price_increase', summary: `Price ${cur < prev ? 'dropped' : 'rose'} from ${prev} to ${cur}${o.unit ? ' ' + o.unit : ''} (${pct.toFixed(1)}%)`, magnitude: Number(pct.toFixed(2)) });
    }
    if (o.attribute === 'discount_pct' && cur !== null && (prev === null || cur > prev) && cur > 0) out.push({ type: 'discount_started', summary: `Discount of ${cur}% observed`, magnitude: cur });
    if (o.eventType === 'product_listing' && previous === undefined) out.push({ type: 'new_product', summary: `Product first seen: ${valueText(o.value)}`, magnitude: null });
    if (o.eventType === 'launch') out.push({ type: 'product_launch', summary: `Launch: ${valueText(o.value)}`, magnitude: null });
    if (o.eventType === 'complaint') out.push({ type: 'complaint', summary: `Complaint: ${valueText(o.value)}`, magnitude: null });
    for (const e of out) {
      this.db.prepare('INSERT OR IGNORE INTO extracted_events (id, workspace_id, observation_id, entity_id, event_type, summary, magnitude, occurred_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
        newId('evt'), workspaceId, obsId, o.entityId, e.type, e.summary, e.magnitude, o.observedAt, nowIso());
    }
    return out.map((e) => e.type);
  }

  get(workspaceId: string, id: string): Observation {
    const r = this.db.prepare('SELECT * FROM market_observations WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('observation not found');
    return toObs(r);
  }

  byIds(workspaceId: string, ids: string[]): Observation[] {
    if (!ids.length) return [];
    return (this.db.prepare(`SELECT * FROM market_observations WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(workspaceId, ...ids) as Row[]).map(toObs);
  }

  list(workspaceId: string, f: { entityId?: string; entityIds?: string[]; attribute?: string; eventType?: string; from?: string; to?: string; includeRejected?: boolean; limit?: number } = {}): Observation[] {
    const where = ['workspace_id = ?'];
    const args: (string | number)[] = [workspaceId];
    if (f.entityId) (where.push('entity_id = ?'), args.push(f.entityId));
    if (f.entityIds?.length) (where.push(`entity_id IN (${f.entityIds.map(() => '?').join(',')})`), args.push(...f.entityIds));
    if (f.attribute) (where.push('attribute = ?'), args.push(f.attribute));
    if (f.eventType) (where.push('event_type = ?'), args.push(f.eventType));
    if (f.from) (where.push('observed_at >= ?'), args.push(f.from));
    if (f.to) (where.push('observed_at < ?'), args.push(f.to));
    if (!f.includeRejected) where.push("validation_status NOT IN ('rejected','superseded')");
    args.push(f.limit ?? 5000);
    return (this.db.prepare(`SELECT * FROM market_observations WHERE ${where.join(' AND ')} ORDER BY observed_at, created_at LIMIT ?`).all(...args) as Row[]).map(toObs);
  }

  /** Historical timeline of one attribute (e.g. price), oldest first, with source provenance. */
  timeline(workspaceId: string, entityId: string, attribute: string, from?: string, to?: string) {
    return this.list(workspaceId, { entityId, attribute, from, to }).map((o) => ({
      observationId: o.id, observedAt: o.observedAt, value: o.newValue, previousValue: o.previousValue, unit: o.unit,
      sourceUrl: o.sourceUrl, rawArtifactId: o.rawArtifactId, confidence: o.confidenceScore, validationStatus: o.validationStatus,
    }));
  }

  events(workspaceId: string, f: { entityId?: string; from?: string; to?: string; types?: string[]; limit?: number } = {}) {
    const where = ['workspace_id = ?'];
    const args: (string | number)[] = [workspaceId];
    if (f.entityId) (where.push('entity_id = ?'), args.push(f.entityId));
    if (f.from) (where.push('occurred_at >= ?'), args.push(f.from));
    if (f.to) (where.push('occurred_at < ?'), args.push(f.to));
    if (f.types?.length) (where.push(`event_type IN (${f.types.map(() => '?').join(',')})`), args.push(...f.types));
    args.push(f.limit ?? 1000);
    return (this.db.prepare(`SELECT * FROM extracted_events WHERE ${where.join(' AND ')} ORDER BY occurred_at LIMIT ?`).all(...args) as Row[]).map((r) => ({
      id: r.id as string, observationId: r.observation_id as string, entityId: r.entity_id as string, eventType: r.event_type as string, summary: r.summary as string, magnitude: r.magnitude === null ? null : Number(r.magnitude), occurredAt: r.occurred_at as string,
    }));
  }

  setValidation(workspaceId: string, id: string, status: ValidationStatus) {
    this.get(workspaceId, id);
    this.db.prepare('UPDATE market_observations SET validation_status = ? WHERE workspace_id = ? AND id = ?').run(status, workspaceId, id);
  }

  /** The raw evidence behind an observation: artifact metadata + source. */
  evidence(workspaceId: string, id: string): { observation: Observation; artifact: RawArtifact | null; source: Row | null } {
    const o = this.get(workspaceId, id);
    const a = o.rawArtifactId ? (this.db.prepare('SELECT * FROM raw_artifacts WHERE workspace_id = ? AND id = ?').get(workspaceId, o.rawArtifactId) as Row | undefined) : undefined;
    const s = o.sourceId ? (this.db.prepare('SELECT id, kind, name, base_url, reliability FROM sources WHERE workspace_id = ? AND id = ?').get(workspaceId, o.sourceId) as Row | undefined) : undefined;
    return { observation: o, artifact: a ? toArtifact(a) : null, source: s ?? null };
  }

  // ---- pain points ----
  linkPainPoint(workspaceId: string, label: string, categoryId: string | null, observationId: string, at: string) {
    const norm = normalizeName(label, 'topic');
    const key = categoryId ?? '';
    let r = this.db.prepare('SELECT * FROM pain_points WHERE workspace_id = ? AND normalized_label = ? AND category_key = ?').get(workspaceId, norm, key) as Row | undefined;
    if (!r) {
      const id = newId('pp');
      this.db.prepare('INSERT INTO pain_points (id, workspace_id, category_entity_id, category_key, label, normalized_label, first_seen_at, last_seen_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, workspaceId, categoryId, key, label, norm, at, at, nowIso());
      r = this.db.prepare('SELECT * FROM pain_points WHERE id = ?').get(id) as Row;
    } else {
      this.db.prepare('UPDATE pain_points SET first_seen_at = MIN(first_seen_at, ?), last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(at, at, r.id as string);
    }
    this.db.prepare('INSERT OR IGNORE INTO pain_point_mentions (pain_point_id, observation_id, workspace_id) VALUES (?,?,?)').run(r.id as string, observationId, workspaceId);
    return r.id as string;
  }

  painPoints(workspaceId: string, f: { categoryId?: string; from?: string; to?: string } = {}) {
    const rows = this.db.prepare(`SELECT p.id, p.label, p.category_entity_id, p.first_seen_at, p.last_seen_at, COUNT(m.observation_id) AS mentions, GROUP_CONCAT(m.observation_id) AS obs
      FROM pain_points p LEFT JOIN pain_point_mentions m ON m.pain_point_id = p.id
      LEFT JOIN market_observations o ON o.id = m.observation_id
      WHERE p.workspace_id = ? AND (? IS NULL OR p.category_entity_id = ?) AND (? IS NULL OR o.observed_at >= ?) AND (? IS NULL OR o.observed_at < ?) AND (o.validation_status IS NULL OR o.validation_status NOT IN ('rejected','superseded'))
      GROUP BY p.id ORDER BY mentions DESC`).all(workspaceId, f.categoryId ?? null, f.categoryId ?? null, f.from ?? null, f.from ?? null, f.to ?? null, f.to ?? null) as Row[];
    return rows.map((r) => ({ id: r.id as string, label: r.label as string, categoryId: (r.category_entity_id as string) ?? null, mentions: Number(r.mentions), observationIds: r.obs ? String(r.obs).split(',') : [], firstSeenAt: r.first_seen_at as string, lastSeenAt: r.last_seen_at as string }));
  }

  // ---- contradictions ----
  addContradiction(workspaceId: string, entityId: string, attribute: string, a: string, b: string, detail: string): boolean {
    const [x, y] = a < b ? [a, b] : [b, a];
    const res = this.db.prepare('INSERT OR IGNORE INTO contradictions (id, workspace_id, entity_id, attribute, observation_a, observation_b, detail, created_at) VALUES (?,?,?,?,?,?,?,?)').run(newId('ctr'), workspaceId, entityId, attribute, x, y, detail, nowIso());
    return Number(res.changes) > 0;
  }

  contradictions(workspaceId: string, entityId?: string) {
    const rows = (entityId
      ? this.db.prepare('SELECT * FROM contradictions WHERE workspace_id = ? AND entity_id = ? ORDER BY created_at DESC').all(workspaceId, entityId)
      : this.db.prepare('SELECT * FROM contradictions WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId)) as Row[];
    return rows.map((r) => ({ id: r.id as string, entityId: r.entity_id as string, attribute: r.attribute as string, observationA: r.observation_a as string, observationB: r.observation_b as string, detail: r.detail as string, resolved: !!r.resolved, createdAt: r.created_at as string }));
  }

  // ---- search ----
  search(workspaceId: string, q: string, limit = 25) {
    const terms = q.replace(/["*()^:]/g, ' ').split(/\s+/).filter(Boolean).map((t) => `"${t}"*`).join(' ');
    if (!terms) return [];
    const rows = this.db.prepare(`SELECT kind, ref_id, title, snippet(knowledge_fts, 4, '[', ']', '…', 12) AS snippet, bm25(knowledge_fts) AS score
      FROM knowledge_fts WHERE knowledge_fts MATCH ? AND workspace_id = ? ORDER BY score LIMIT ?`).all(terms, workspaceId, limit) as Row[];
    return rows.map((r) => ({ kind: r.kind as string, id: r.ref_id as string, title: r.title as string, snippet: r.snippet as string, score: Number(r.score) }));
  }
}
