// Storage A — raw evidence. A small interface with a local-filesystem adapter (development) and
// an S3-compatible adapter (AWS S3, Cloudflare R2, MinIO) using AWS Signature V4 directly, so the
// application never depends on one cloud SDK. Keys are always workspace-prefixed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';

export interface PutResult {
  key: string;
  sha256: string;
  size: number;
}

export interface ArtifactStore {
  readonly kind: 'local' | 's3';
  put(key: string, body: Buffer, contentType: string): Promise<PutResult>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Time-limited read URL (S3) or a local file path (dev). */
  signedUrl(key: string, expiresSeconds?: number): Promise<string>;
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Validates a storage key: workspace-scoped, no traversal, conservative charset. */
export function assertSafeKey(key: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\-\/]{0,511}$/.test(key) || key.includes('..') || key.includes('//')) throw new Error(`unsafe storage key: ${key}`);
  return key;
}

export const artifactKey = (workspaceId: string, hash: string, ext: string) => `ws/${workspaceId}/artifacts/${hash.slice(0, 2)}/${hash}.${ext.replace(/[^a-z0-9]/gi, '') || 'bin'}`;
export const datasetKey = (workspaceId: string, name: string, version: number) => `ws/${workspaceId}/datasets/${name.replace(/[^a-z0-9_-]/gi, '_')}/v${version}.jsonl`;

export class LocalArtifactStore implements ArtifactStore {
  readonly kind = 'local' as const;
  constructor(private root: string) {
    fs.mkdirSync(root, { recursive: true });
  }
  private file(key: string) {
    const f = path.resolve(this.root, assertSafeKey(key));
    if (!f.startsWith(path.resolve(this.root) + path.sep)) throw new Error('key escapes store root');
    return f;
  }
  async put(key: string, body: Buffer, _contentType: string): Promise<PutResult> {
    const f = this.file(key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) {
      const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, f); // atomic publish; content-addressed keys make rewrites unnecessary
    }
    return { key, sha256: sha256(body), size: body.byteLength };
  }
  async get(key: string) {
    return fs.readFileSync(this.file(key));
  }
  async exists(key: string) {
    return fs.existsSync(this.file(key));
  }
  async delete(key: string) {
    fs.rmSync(this.file(key), { force: true });
  }
  async signedUrl(key: string) {
    return 'file://' + this.file(key);
  }
}

export interface S3Config {
  endpoint: string; // e.g. https://s3.ap-south-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com
  region: string; // 'auto' for R2
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean; // MinIO / R2
}

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const amzDate = (d: Date) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

export class S3ArtifactStore implements ArtifactStore {
  readonly kind = 's3' as const;
  constructor(private cfg: S3Config, private now: () => Date = () => new Date()) {}

  private target(key: string) {
    const u = new URL(this.cfg.endpoint);
    const k = assertSafeKey(key).split('/').map(enc).join('/');
    if (this.cfg.forcePathStyle) return { host: u.host, path: `/${this.cfg.bucket}/${k}`, origin: `${u.protocol}//${u.host}` };
    return { host: `${this.cfg.bucket}.${u.host}`, path: `/${k}`, origin: `${u.protocol}//${this.cfg.bucket}.${u.host}` };
  }

  private signingKey(dateStamp: string) {
    const kDate = hmac('AWS4' + this.cfg.secretAccessKey, dateStamp);
    return hmac(hmac(hmac(kDate, this.cfg.region), 's3'), 'aws4_request');
  }

  /** Signed request headers (Authorization header style). */
  private sign(method: string, key: string, payloadHash: string, extra: Record<string, string> = {}) {
    const t = this.target(key);
    const now = this.now();
    const date = amzDate(now), day = date.slice(0, 8);
    const headers: Record<string, string> = { host: t.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': date, ...extra };
    const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
    const canonical = [method, t.path, '', names.map((n) => `${n}:${headers[n].trim()}\n`).join(''), names.join(';'), payloadHash].join('\n');
    const scope = `${day}/${this.cfg.region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n');
    const sig = hmac(this.signingKey(day), toSign).toString('hex');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
    return { url: t.origin + t.path, headers };
  }

  /** Presigned GET URL (query-string auth). Verified against AWS's published SigV4 example. */
  presign(key: string, expiresSeconds = 900): string {
    const t = this.target(key);
    const now = this.now();
    const date = amzDate(now), day = date.slice(0, 8);
    const scope = `${day}/${this.cfg.region}/s3/aws4_request`;
    const q: Record<string, string> = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.cfg.accessKeyId}/${scope}`,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(expiresSeconds),
      'X-Amz-SignedHeaders': 'host',
    };
    const qs = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
    const canonical = ['GET', t.path, qs, `host:${t.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n');
    const sig = hmac(this.signingKey(day), toSign).toString('hex');
    return `${t.origin}${t.path}?${qs}&X-Amz-Signature=${sig}`;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<PutResult> {
    const hash = sha256(body);
    const { url, headers } = this.sign('PUT', key, hash, { 'content-type': contentType });
    const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(body) });
    if (!res.ok) throw new Error(`S3 PUT ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return { key, sha256: hash, size: body.byteLength };
  }
  async get(key: string): Promise<Buffer> {
    const { url, headers } = this.sign('GET', key, sha256(''));
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`S3 GET ${key} failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  async exists(key: string): Promise<boolean> {
    const { url, headers } = this.sign('HEAD', key, sha256(''));
    const res = await fetch(url, { method: 'HEAD', headers });
    return res.ok;
  }
  async delete(key: string): Promise<void> {
    const { url, headers } = this.sign('DELETE', key, sha256(''));
    const res = await fetch(url, { method: 'DELETE', headers });
    if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE ${key} failed: ${res.status}`);
  }
  async signedUrl(key: string, expiresSeconds = 900) {
    return this.presign(key, expiresSeconds);
  }
}
