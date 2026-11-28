import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FsOperator } from '../../src/runtime/computer/filesystem/fsOperator';
import { PathGuard } from '../../src/runtime/permissions/pathGuard';
import { tmpDir } from '../helpers';

function fixture() {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'raw'));
  fs.writeFileSync(path.join(root, 'raw', 'wedding_edit.prproj'), 'project');
  fs.writeFileSync(path.join(root, 'raw', 'wedding_clip.mp4'), Buffer.alloc(2048));
  fs.writeFileSync(path.join(root, 'raw', 'notes.md'), '# Wedding\nshot list');
  return root;
}

describe('FsOperator', () => {
  it('searches by category/extension within scope', async () => {
    const root = fixture();
    const op = new FsOperator(new PathGuard([root], []));
    const r = await op.search(root, { category: 'project' });
    expect(r.results.map((x) => path.basename(x.path))).toEqual(['wedding_edit.prproj']);
    const v = await op.search(root, { extensions: ['mp4'] });
    expect(v.results).toHaveLength(1);
    await expect(op.search('/etc', {})).rejects.toThrow(/Not authorised/);
  });

  it('validates, applies and verifies moves; never overwrites', async () => {
    const root = fixture();
    const op = new FsOperator(new PathGuard([root], [root]));
    const ops = [
      { op: 'mkdir' as const, path: path.join(root, 'Wedding') },
      { op: 'move' as const, from: path.join(root, 'raw', 'wedding_edit.prproj'), to: path.join(root, 'Wedding', 'wedding_edit.prproj') },
      { op: 'move' as const, from: path.join(root, 'raw', 'wedding_clip.mp4'), to: path.join(root, 'Wedding', 'wedding_clip.mp4') },
    ];
    expect(op.validate(ops)).toEqual([]);
    const res = await op.apply(ops);
    expect(res.every((r) => r.ok && r.verified)).toBe(true);
    expect(fs.existsSync(path.join(root, 'Wedding', 'wedding_clip.mp4'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'raw', 'wedding_clip.mp4'))).toBe(false);
    // Overwrite is refused
    fs.writeFileSync(path.join(root, 'raw', 'x.md'), 'a');
    const bad = op.validate([{ op: 'copy', from: path.join(root, 'raw', 'x.md'), to: path.join(root, 'raw', 'notes.md') }]);
    expect(bad[0]).toMatch(/already exists/);
    await expect(op.writeNew(path.join(root, 'raw', 'notes.md'), 'x')).rejects.toThrow();
  });

  it('refuses writes outside writable folders', async () => {
    const root = fixture();
    const op = new FsOperator(new PathGuard([root], []));
    expect(op.validate([{ op: 'mkdir', path: path.join(root, 'New') }])[0]).toMatch(/Not authorised to modify/);
  });
});
