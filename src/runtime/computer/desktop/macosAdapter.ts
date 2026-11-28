// macOS ComputerAdapter: native helper (Accessibility/AXUIElement, CGEvent input, AVFoundation)
// plus system tools (`screencapture`, `open`). Permissions are attributed by macOS to the app
// that launched the runtime (Spidyy.app, or Terminal/Electron during development).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppInfo, AxNode, ComputerAdapter, DesktopPermissions, WindowInfo } from './computerAdapter';

const exec = promisify(execFile);

export class MacOSAdapter implements ComputerAdapter {
  readonly platform = 'darwin';
  constructor(private helperPath: string) {}

  private helperAvailable(): boolean {
    return fs.existsSync(this.helperPath);
  }

  private async helper<T = Record<string, unknown>>(args: string[], timeout = 15000): Promise<T> {
    if (!this.helperAvailable()) throw new Error(`native helper missing at ${this.helperPath} — run "npm run build:native"`);
    let stdout = '';
    try {
      ({ stdout } = await exec(this.helperPath, args, { timeout, maxBuffer: 20 * 1024 * 1024 }));
    } catch (e) {
      const err = e as { stdout?: string; message: string };
      stdout = err.stdout || '';
      if (!stdout) throw new Error(`helper ${args[0]} failed: ${err.message}`);
    }
    const parsed = JSON.parse(stdout.trim().split('\n').pop() || '{}');
    if (parsed.error) throw new Error(String(parsed.error));
    return parsed as T;
  }

  async permissions(): Promise<DesktopPermissions> {
    const notes: string[] = [];
    if (!this.helperAvailable()) return { accessibility: null, screenRecording: null, helperAvailable: false, notes: ['Native helper not built (npm run build:native).'] };
    const p = await this.helper<{ accessibility: boolean; screenRecording: boolean }>(['permissions']);
    if (!p.accessibility) notes.push('Accessibility: needed to read app interfaces and send mouse/keyboard input. System Settings → Privacy & Security → Accessibility.');
    if (!p.screenRecording) notes.push('Screen Recording: needed to see the desktop. System Settings → Privacy & Security → Screen & System Audio Recording.');
    return { ...p, helperAvailable: true, notes };
  }

  async requestPermissions(): Promise<DesktopPermissions> {
    await this.helper(['request-permissions']).catch(() => undefined);
    return this.permissions();
  }

  async screenshot() {
    const file = path.join(os.tmpdir(), `spidyy-shot-${process.pid}-${Date.now()}.jpg`);
    try {
      await exec('screencapture', ['-x', '-t', 'jpg', file], { timeout: 15000 });
      // Downscale for transport/model (Retina screenshots are large).
      await exec('sips', ['-Z', '1440', '-s', 'formatOptions', '60', file], { timeout: 15000 }).catch(() => undefined);
      const data = fs.readFileSync(file);
      if (data.byteLength < 1000) throw new Error('empty screenshot — Screen Recording permission is probably missing');
      const { stdout } = await exec('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]);
      const w = Number(/pixelWidth: (\d+)/.exec(stdout)?.[1] || 0);
      const h = Number(/pixelHeight: (\d+)/.exec(stdout)?.[1] || 0);
      return { data, mime: 'image/jpeg', width: w, height: h };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  screenSize() {
    return this.helper<{ width: number; height: number; scale: number }>(['screen-size']);
  }
  frontmostApp() {
    return this.helper<AppInfo>(['frontmost']);
  }
  async runningApps() {
    return (await this.helper<{ apps: AppInfo[] }>(['apps'])).apps;
  }
  async windows() {
    return (await this.helper<{ windows: WindowInfo[] }>(['windows'])).windows;
  }
  async accessibilityTree(pid: number, maxNodes = 400) {
    return (await this.helper<{ nodes: AxNode[] }>(['ax-tree', String(pid), String(maxNodes)], 20000)).nodes;
  }
  async pressElement(pid: number, index: number) {
    const r = await this.helper<{ ok: boolean; code: number }>(['ax-press', String(pid), String(index)]);
    if (!r.ok) throw new Error(`AXPress failed (code ${r.code})`);
  }
  async setElementValue(pid: number, index: number, text: string) {
    const r = await this.helper<{ ok: boolean; code: number }>(['ax-set-value', String(pid), String(index), text]);
    if (!r.ok) throw new Error(`set value failed (code ${r.code})`);
  }
  async click(x: number, y: number, opts: { count?: number; right?: boolean } = {}) {
    await this.helper(['click', String(x), String(y), String(opts.count || 1), opts.right ? 'right' : 'left']);
  }
  async scroll(dy: number) {
    await this.helper(['scroll', String(Math.round(dy))]);
  }
  async typeText(text: string) {
    await this.helper(['type', text], 60000);
  }
  async keyCombo(combo: string) {
    await this.helper(['key', combo]);
  }
  async launchApp(name: string) {
    if (!/^[\w .&'-]{1,80}$/.test(name)) throw new Error('invalid application name');
    await exec('open', ['-a', name], { timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1500));
  }
  async activate(pid: number) {
    await this.helper(['activate', String(pid)]);
  }
  async openFile(p: string, app?: string) {
    await exec('open', app ? ['-a', app, p] : [p], { timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1500));
  }
  videoFrames(videoPath: string, outDir: string, count: number) {
    return this.helper<{ duration: number; frames: { path: string; t: number }[] }>(['frames', videoPath, outDir, String(count)], 90000);
  }
}
