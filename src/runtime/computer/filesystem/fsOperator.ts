// Controlled filesystem operator. All paths pass through PathGuard. Destructive operations
// (delete, overwrite) are not offered; moves never overwrite; every change is verified on disk.
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import type { PathGuard } from '../../permissions/pathGuard';
import { categorize } from '../../crawler/adapters/localFiles';
import { parseFile, spotlightMetadata } from '../../crawler/adapters/document';

export type FileOp =
  | { op: 'mkdir'; path: string }
  | { op: 'move'; from: string; to: string }
  | { op: 'copy'; from: string; to: string }
  | { op: 'rename'; from: string; to: string };

export interface OpResult {
  op: FileOp;
  ok: boolean;
  verified: boolean;
  error?: string;
}

export class FsOperator {
  constructor(private guard: PathGuard) {}

  async list(dir: string, limit = 200) {
    const d = this.guard.assertRead(dir);
    const entries = await fs.readdir(d, { withFileTypes: true });
    const out: { name: string; type: 'dir' | 'file'; size?: number; mtime?: number; category?: string }[] = [];
    for (const e of entries.slice(0, limit)) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) out.push({ name: e.name, type: 'dir' });
      else if (e.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        out.push({ name: e.name, type: 'file', size: st?.size, mtime: st?.mtimeMs, category: categorize(full) });
      }
    }
    return { dir: d, entries: out, truncated: entries.length > limit };
  }

  async search(root: string, opts: { nameContains?: string; extensions?: string[]; category?: string; sortBy?: 'mtime' | 'size' | 'name'; limit?: number; maxDepth?: number }) {
    const start = this.guard.assertRead(root);
    const exts = (opts.extensions || []).map((e) => (e.startsWith('.') ? e : '.' + e).toLowerCase());
    const needle = opts.nameContains?.toLowerCase();
    const results: { path: string; size: number; mtime: number; category: string }[] = [];
    const queue: { dir: string; depth: number }[] = [{ dir: start, depth: 0 }];
    let scanned = 0;
    while (queue.length && scanned < 20000) {
      const { dir, depth } = queue.shift()!;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        scanned++;
        const full = path.join(dir, e.name);
        if (e.isDirectory() && !/\.(fcpbundle|imovielibrary|rtfd)$/i.test(e.name)) {
          if (depth < (opts.maxDepth ?? 6)) queue.push({ dir: full, depth: depth + 1 });
          continue;
        }
        const ext = path.extname(e.name).toLowerCase();
        if (exts.length && !exts.includes(ext)) continue;
        if (needle && !e.name.toLowerCase().includes(needle)) continue;
        const cat = categorize(full);
        if (opts.category && cat !== opts.category) continue;
        const st = await fs.stat(full).catch(() => null);
        if (!st) continue;
        results.push({ path: full, size: st.size, mtime: st.mtimeMs, category: cat });
      }
    }
    const sortBy = opts.sortBy || 'mtime';
    results.sort((a, b) => (sortBy === 'name' ? a.path.localeCompare(b.path) : sortBy === 'size' ? b.size - a.size : b.mtime - a.mtime));
    return { root: start, scanned, results: results.slice(0, opts.limit || 50), total: results.length };
  }

  async inspect(p: string) {
    const r = this.guard.assertRead(p);
    const st = await fs.stat(r);
    const category = categorize(r);
    const spotlight = await spotlightMetadata(r);
    return { path: r, size: st.size, mtime: st.mtimeMs, created: st.birthtimeMs, isDir: st.isDirectory(), category, spotlight };
  }

  async read(p: string, maxChars = 30000) {
    const r = this.guard.assertRead(p);
    const doc = await parseFile(r);
    return { path: r, format: doc.format, text: doc.text.slice(0, maxChars), totalChars: doc.text.length, headings: doc.headings, note: doc.note };
  }

  /** Creates a NEW file inside a writable folder. Never overwrites. */
  async writeNew(p: string, content: string | Buffer): Promise<string> {
    const r = this.guard.assertWrite(p);
    await fs.mkdir(path.dirname(r), { recursive: true });
    await fs.writeFile(r, content, { flag: 'wx' });
    return r;
  }

  validate(ops: FileOp[]): string[] {
    const problems: string[] = [];
    for (const o of ops) {
      try {
        if (o.op === 'mkdir') this.guard.assertWrite(o.path);
        else {
          this.guard.assertWrite(o.from);
          this.guard.assertWrite(o.to);
          if (!fss.existsSync(o.from)) problems.push(`source does not exist: ${o.from}`);
          if (fss.existsSync(o.to)) problems.push(`destination already exists (no overwrite): ${o.to}`);
        }
      } catch (e) {
        problems.push((e as Error).message);
      }
    }
    return problems;
  }

  /** Executes approved operations one by one and verifies each against the filesystem. */
  async apply(ops: FileOp[]): Promise<OpResult[]> {
    const results: OpResult[] = [];
    for (const o of ops) {
      try {
        if (o.op === 'mkdir') {
          const r = this.guard.assertWrite(o.path);
          await fs.mkdir(r, { recursive: true });
          const ok = (await fs.stat(r)).isDirectory();
          results.push({ op: o, ok: true, verified: ok });
          continue;
        }
        const from = this.guard.assertWrite(o.from);
        const to = this.guard.assertWrite(o.to);
        if (fss.existsSync(to)) throw new Error('destination exists');
        await fs.mkdir(path.dirname(to), { recursive: true });
        const before = await fs.stat(from);
        if (o.op === 'copy') await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
        else await fs.rename(from, to).catch(async (e: NodeJS.ErrnoException) => {
          if (e.code !== 'EXDEV') throw e;
          await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
          await fs.rm(from, { recursive: true });
        });
        const after = await fs.stat(to).catch(() => null);
        const sourceGone = o.op === 'copy' ? true : !fss.existsSync(from);
        const verified = !!after && (before.isDirectory() || after.size === before.size) && sourceGone;
        results.push({ op: o, ok: true, verified });
      } catch (e) {
        results.push({ op: o, ok: false, verified: false, error: (e as Error).message });
      }
    }
    return results;
  }
}
