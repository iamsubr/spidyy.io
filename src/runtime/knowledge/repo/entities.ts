// Market entities (brands, products, categories, topics) with deterministic entity resolution:
// normalised names, aliases and token-overlap matching. Every resolution returns a confidence so
// low-confidence matches can be reviewed (and become learning examples).
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { j, nowIso, NotFoundError, pj, type Row } from './common';

export type EntityType = 'brand' | 'product' | 'category' | 'topic';
export interface MarketEntity {
  id: string;
  workspaceId: string;
  entityType: EntityType;
  name: string;
  normalizedName: string;
  parentId: string | null;
  aliases: string[];
  attributes: Record<string, unknown>;
  createdAt: string;
}

const LEGAL_SUFFIX = /\b(pvt|private|ltd|limited|llp|inc|co|company|india|official|store|shop|the)\b/g;
const SIZE_NOISE = /\b\d+(\.\d+)?\s?(ml|g|gm|gms|kg|l|oz|pcs|pack|x)\b/g;

export function normalizeName(name: string, type: EntityType = 'brand'): string {
  let s = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/[®™©]/g, '').replace(/&/g, ' and ');
  if (type === 'brand') s = s.replace(LEGAL_SUFFIX, ' ');
  s = s.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return s || name.toLowerCase().trim();
}

/** Token-set similarity in [0,1], tolerant of size/pack noise for products. */
export function nameSimilarity(a: string, b: string): number {
  const toks = (s: string) => new Set(s.replace(SIZE_NOISE, ' ').split(' ').filter((t) => t.length > 1));
  const A = toks(a), B = toks(b);
  if (!A.size || !B.size) return a === b ? 1 : 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.max(A.size, B.size);
}

const toEntity = (r: Row): MarketEntity => ({ id: r.id as string, workspaceId: r.workspace_id as string, entityType: r.entity_type as EntityType, name: r.name as string, normalizedName: r.normalized_name as string, parentId: (r.parent_id as string) ?? null, aliases: pj(r.aliases, []), attributes: pj(r.attributes, {}), createdAt: r.created_at as string });

export interface ResolveResult {
  entity: MarketEntity;
  created: boolean;
  matchConfidence: number;
  matchedBy: 'exact' | 'alias' | 'fuzzy' | 'new';
}

export class EntityRepo {
  constructor(private db: DatabaseSync) {}

  get(workspaceId: string, id: string): MarketEntity {
    const r = this.db.prepare('SELECT * FROM market_entities WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Row | undefined;
    if (!r) throw new NotFoundError('entity not found');
    return toEntity(r);
  }

  list(workspaceId: string, opts: { type?: EntityType; parentId?: string; q?: string; limit?: number } = {}): MarketEntity[] {
    const where = ['workspace_id = ?'];
    const args: (string | number)[] = [workspaceId];
    if (opts.type) (where.push('entity_type = ?'), args.push(opts.type));
    if (opts.parentId) (where.push('parent_id = ?'), args.push(opts.parentId));
    if (opts.q) (where.push('normalized_name LIKE ?'), args.push(`%${normalizeName(opts.q, 'topic')}%`));
    args.push(opts.limit ?? 200);
    return (this.db.prepare(`SELECT * FROM market_entities WHERE ${where.join(' AND ')} ORDER BY name LIMIT ?`).all(...args) as Row[]).map(toEntity);
  }

  /**
   * Finds the entity this name refers to, or creates it. Fuzzy matches above `threshold` are
   * accepted with their similarity as confidence; below it a new entity is created.
   */
  resolve(workspaceId: string, input: { type: EntityType; name: string; parentId?: string | null; aliases?: string[]; attributes?: Record<string, unknown> }, threshold = 0.8): ResolveResult {
    const norm = normalizeName(input.name, input.type);
    const parentKey = input.parentId ?? '';
    const exact = this.db.prepare('SELECT * FROM market_entities WHERE workspace_id = ? AND entity_type = ? AND normalized_name = ? AND parent_key = ?').get(workspaceId, input.type, norm, parentKey) as Row | undefined;
    if (exact) return { entity: toEntity(exact), created: false, matchConfidence: 1, matchedBy: 'exact' };
    const candidates = (this.db.prepare('SELECT * FROM market_entities WHERE workspace_id = ? AND entity_type = ? AND parent_key = ?').all(workspaceId, input.type, parentKey) as Row[]).map(toEntity);
    for (const c of candidates) if (c.aliases.map((a) => normalizeName(a, input.type)).includes(norm)) return { entity: c, created: false, matchConfidence: 0.95, matchedBy: 'alias' };
    let best: MarketEntity | null = null;
    let bestScore = 0;
    for (const c of candidates) {
      const s = nameSimilarity(norm, c.normalizedName);
      if (s > bestScore) (best = c), (bestScore = s);
    }
    if (best && bestScore >= threshold) {
      this.addAlias(workspaceId, best.id, input.name);
      return { entity: this.get(workspaceId, best.id), created: false, matchConfidence: Number(bestScore.toFixed(3)), matchedBy: 'fuzzy' };
    }
    const id = newId('ent');
    this.db.prepare('INSERT INTO market_entities (id, workspace_id, entity_type, name, normalized_name, parent_id, parent_key, aliases, attributes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      id, workspaceId, input.type, input.name.trim(), norm, input.parentId ?? null, parentKey, j(input.aliases ?? []), j(input.attributes ?? {}), nowIso());
    if (input.type === 'brand') this.db.prepare('INSERT INTO brands (entity_id, workspace_id, website, is_competitor, is_own_brand) VALUES (?,?,?,?,?)').run(id, workspaceId, (input.attributes?.website as string) ?? null, input.attributes?.isOwnBrand ? 0 : 1, input.attributes?.isOwnBrand ? 1 : 0);
    if (input.type === 'product') this.db.prepare('INSERT INTO products (entity_id, workspace_id, brand_entity_id, category_entity_id, url, sku) VALUES (?,?,?,?,?,?)').run(id, workspaceId, input.parentId ?? null, (input.attributes?.categoryId as string) ?? null, (input.attributes?.url as string) ?? null, (input.attributes?.sku as string) ?? null);
    this.db.prepare('INSERT INTO knowledge_fts (workspace_id, kind, ref_id, title, body) VALUES (?,?,?,?,?)').run(workspaceId, 'entity', id, input.name, `${input.type} ${(input.aliases ?? []).join(' ')}`);
    return { entity: this.get(workspaceId, id), created: true, matchConfidence: 1, matchedBy: 'new' };
  }

  addAlias(workspaceId: string, id: string, alias: string) {
    const e = this.get(workspaceId, id);
    if (e.aliases.includes(alias) || e.name === alias) return;
    this.db.prepare('UPDATE market_entities SET aliases = ? WHERE id = ? AND workspace_id = ?').run(j([...e.aliases, alias]), id, workspaceId);
  }

  /** Merge a duplicate into a canonical entity (e.g. after a human corrects a resolution). */
  merge(workspaceId: string, keepId: string, dropId: string) {
    const drop = this.get(workspaceId, dropId);
    this.get(workspaceId, keepId);
    this.db.prepare('UPDATE market_observations SET entity_id = ? WHERE workspace_id = ? AND entity_id = ?').run(keepId, workspaceId, dropId);
    this.db.prepare('UPDATE extracted_events SET entity_id = ? WHERE workspace_id = ? AND entity_id = ?').run(keepId, workspaceId, dropId);
    this.db.prepare('UPDATE market_entities SET parent_id = ?, parent_key = ? WHERE workspace_id = ? AND parent_id = ?').run(keepId, keepId, workspaceId, dropId);
    this.addAlias(workspaceId, keepId, drop.name);
    this.db.prepare('DELETE FROM market_entities WHERE workspace_id = ? AND id = ?').run(workspaceId, dropId);
  }
}
