import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PathGuard, PermissionError } from '../../src/runtime/permissions/pathGuard';
import { tmpDir } from '../helpers';

describe('PathGuard', () => {
  it('allows only authorised folders and blocks traversal and symlink escapes', () => {
    const root = tmpDir();
    const allowed = path.join(root, 'allowed');
    const secret = path.join(root, 'secret');
    fs.mkdirSync(allowed);
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(secret, 'key.txt'), 'x');
    fs.symlinkSync(secret, path.join(allowed, 'link'));
    const g = new PathGuard([allowed], []);
    expect(g.canRead(path.join(allowed, 'a.txt'))).toBe(true);
    expect(g.canRead(path.join(allowed, '..', 'secret', 'key.txt'))).toBe(false);
    expect(g.canRead(path.join(allowed, 'link', 'key.txt'))).toBe(false);
    expect(() => g.assertWrite(path.join(allowed, 'a.txt'))).toThrow(PermissionError);
    expect(g.canRead(allowed + 'x/file')).toBe(false); // prefix trick
  });
  it('write roots imply read', () => {
    const root = tmpDir();
    const g = new PathGuard([], [root]);
    expect(g.canWrite(path.join(root, 'new', 'file.md'))).toBe(true);
    expect(g.canRead(path.join(root, 'x'))).toBe(true);
  });
});
