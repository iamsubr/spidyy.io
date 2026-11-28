import type { DatabaseSync } from 'node:sqlite';
export type Row = Record<string, unknown>;
export const nowIso = () => new Date().toISOString();
export const j = (v: unknown) => JSON.stringify(v ?? null);
export function pj<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
export class NotFoundError extends Error {}
export class ForbiddenError extends Error {}
export class ConflictError extends Error {}
export interface Ctx {
  db: DatabaseSync;
}
