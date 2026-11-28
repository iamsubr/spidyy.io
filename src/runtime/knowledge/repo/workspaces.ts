// Workspaces (tenants) and API keys. Secrets are random 32-byte tokens shown once; only their
// sha256 is stored. Roles: admin (everything), analyst (read + analyse), reviewer (read + feedback),
// ingest (push captures only).
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../util/ids';
import { sha256 } from '../storage/artifactStore';
import { nowIso, NotFoundError, type Row } from './common';

export type Role = 'admin' | 'analyst' | 'reviewer' | 'ingest';
export interface Workspace {
  id: string;
  name: string;
  retentionDays: number | null;
  trainingExportAllowed: boolean;
  createdAt: string;
}
export interface Principal {
  workspaceId: string;
  role: Role;
  keyId: string;
  label: string;
}

const toWs = (r: Row): Workspace => ({ id: r.id as string, name: r.name as string, retentionDays: (r.retention_days as number) ?? null, trainingExportAllowed: !!r.training_export_allowed, createdAt: r.created_at as string });

export class WorkspaceRepo {
  constructor(private db: DatabaseSync) {}

  create(name: string, opts: { id?: string; retentionDays?: number | null } = {}): Workspace {
    const id = opts.id || newId('ws');
    this.db.prepare('INSERT INTO workspaces (id, name, retention_days, training_export_allowed, created_at) VALUES (?,?,?,0,?)').run(id, name, opts.retentionDays ?? null, nowIso());
    return this.get(id);
  }

  ensure(id: string, name: string): Workspace {
    const r = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
    return r ? toWs(r) : this.create(name, { id });
  }

  get(id: string): Workspace {
    const r = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new NotFoundError('workspace not found');
    return toWs(r);
  }

  update(id: string, patch: { name?: string; retentionDays?: number | null; trainingExportAllowed?: boolean }): Workspace {
    const cur = this.get(id);
    this.db.prepare('UPDATE workspaces SET name = ?, retention_days = ?, training_export_allowed = ? WHERE id = ?').run(
      patch.name ?? cur.name,
      patch.retentionDays === undefined ? cur.retentionDays : patch.retentionDays,
      (patch.trainingExportAllowed ?? cur.trainingExportAllowed) ? 1 : 0,
      id,
    );
    return this.get(id);
  }

  createApiKey(workspaceId: string, role: Role, label: string): { id: string; secret: string } {
    this.get(workspaceId);
    const secret = `spk_${randomBytes(32).toString('base64url')}`;
    const id = newId('key');
    this.db.prepare('INSERT INTO api_keys (id, workspace_id, key_hash, label, role, created_at) VALUES (?,?,?,?,?,?)').run(id, workspaceId, sha256(secret), label, role, nowIso());
    return { id, secret };
  }

  revokeApiKey(workspaceId: string, keyId: string) {
    this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?').run(nowIso(), keyId, workspaceId);
  }

  authenticate(secret: string): Principal | null {
    if (!secret || !secret.startsWith('spk_')) return null;
    const r = this.db.prepare('SELECT id, workspace_id, role, label FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha256(secret)) as Row | undefined;
    return r ? { workspaceId: r.workspace_id as string, role: r.role as Role, keyId: r.id as string, label: r.label as string } : null;
  }
}
