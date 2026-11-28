// Permission-aware filesystem boundary. Every filesystem path an engine or model-requested tool
// touches is resolved (symlinks included) and checked against the task's authorised directories.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export class PermissionError extends Error {}

function real(p: string): string {
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  try {
    return fs.realpathSync.native(abs);
  } catch {
    // Non-existent target (e.g. a file about to be created): resolve its parent.
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(real(parent), path.basename(abs));
  }
}

const within = (child: string, root: string) => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export class PathGuard {
  private read: string[];
  private write: string[];
  constructor(readDirs: string[], writeDirs: string[], private extraWrite: string[] = []) {
    this.read = readDirs.map(real);
    this.write = [...writeDirs, ...extraWrite].map(real);
  }

  readRoots(): string[] {
    return [...this.read];
  }
  writeRoots(): string[] {
    return [...this.write];
  }

  resolve(p: string): string {
    return real(p);
  }

  canRead(p: string): boolean {
    const r = real(p);
    return this.read.some((root) => within(r, root)) || this.write.some((root) => within(r, root));
  }

  canWrite(p: string): boolean {
    const r = real(p);
    return this.write.some((root) => within(r, root));
  }

  assertRead(p: string): string {
    const r = real(p);
    if (!this.canRead(r)) throw new PermissionError(`Not authorised to read ${r}. Authorised folders: ${this.read.join(', ') || '(none)'}`);
    return r;
  }

  assertWrite(p: string): string {
    const r = real(p);
    if (!this.canWrite(r)) throw new PermissionError(`Not authorised to modify ${r}. Writable folders: ${this.write.join(', ') || '(none)'}`);
    return r;
  }
}
