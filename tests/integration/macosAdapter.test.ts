import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MacOSAdapter } from '../../src/runtime/computer/desktop/macosAdapter';
import { tmpDir } from '../helpers';

const helper = path.join(__dirname, '../../dist/native/spidyy-helper');
const SAMPLE = '/System/Library/PrivateFrameworks/Slideshows.framework/Versions/A/Resources/Content/Styles/PhotoMobile.mrbStyle/Contents/Resources/Preview.mov';
const run = process.platform === 'darwin' && fs.existsSync(helper);

describe.skipIf(!run)('macOS ComputerAdapter (native helper)', () => {
  const a = new MacOSAdapter(helper);
  it('reports permissions honestly', async () => {
    const p = await a.permissions();
    expect(p.helperAvailable).toBe(true);
    expect(typeof p.accessibility).toBe('boolean');
    expect(typeof p.screenRecording).toBe('boolean');
  });
  it('lists running apps, windows and the frontmost app', async () => {
    const apps = await a.runningApps();
    expect(apps.some((x) => x.bundleId === 'com.apple.finder')).toBe(true);
    expect(Array.isArray(await a.windows())).toBe(true);
    expect((await a.frontmostApp()).pid).toBeGreaterThan(0);
    expect((await a.screenSize()).width).toBeGreaterThan(0);
  });
  it.skipIf(!fs.existsSync(SAMPLE))('extracts frames from a video with AVFoundation', async () => {
    const out = tmpDir();
    const r = await a.videoFrames(SAMPLE, out, 3);
    expect(r.duration).toBeGreaterThan(1);
    expect(r.frames).toHaveLength(3);
    for (const f of r.frames) expect(fs.statSync(f.path).size).toBeGreaterThan(1000);
  });
  it('rejects unsafe application names', async () => {
    await expect(a.launchApp('Finder; rm -rf /')).rejects.toThrow(/invalid application name/);
  });
});
