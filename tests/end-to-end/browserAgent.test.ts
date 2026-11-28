// End-to-end: real headless Chrome + real TaskRunner tools, driven by a scripted model, on a
// local "studio" page with a file upload, metadata fields and a Publish button. This exercises
// the generic browser operator (no site-specific integration) and the confirmation gate.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TaskRunner } from '../../src/runtime/orchestration/taskRunner';
import { BrowserOperator } from '../../src/runtime/computer/browser/browserOperator';
import { UnsupportedAdapter } from '../../src/runtime/computer/desktop/unsupportedAdapter';
import { Mutex } from '../../src/runtime/util/async';
import { DEFAULT_SETTINGS } from '../../src/runtime/storage/db';
import type { ChatRequest, ChatResponse, ModelProvider, Part } from '../../src/runtime/intelligence/providers/provider';
import { makeTask, setupGraph, startSite, tmpDir } from '../helpers';

const STUDIO = `<!doctype html><html><head><title>Studio</title></head><body>
<h1>Upload video</h1>
<input type="file" id="file" aria-label="Select video file">
<p id="upload-state">No file</p>
<input id="title" aria-label="Title" placeholder="Title">
<textarea id="desc" aria-label="Description"></textarea>
<input id="tags" aria-label="Tags">
<input type="password" aria-label="Password">
<button id="publish" onclick="if(document.getElementById('file').files.length&&document.getElementById('title').value){document.getElementById('status').textContent='Published: '+document.getElementById('title').value}">Publish</button>
<p id="status">Draft</p>
<script>document.getElementById('file').addEventListener('change',e=>{document.getElementById('upload-state').textContent='Uploaded '+e.target.files[0].name+' ('+e.target.files[0].size+' bytes)'})</script>
</body></html>`;

class Scripted implements ModelProvider {
  readonly id = 'anthropic' as const;
  readonly model = 'scripted-e2e';
  readonly supportsVision = false;
  turn = 0;
  log: string[] = [];
  constructor(private script: (lastResult: string, turn: number) => Part[]) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.tools.length === 1) return { message: { role: 'assistant', parts: [{ type: 'tool_call', id: 'p', name: 'submit_plan', input: { objective: 'Upload and publish', success_criteria: ['Published'], steps: ['Open studio', 'Upload', 'Fill metadata', 'Publish after approval', 'Verify'], needs_desktop: false } }] }, stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 }, model: this.model };
    const last = req.messages[req.messages.length - 1].parts.map((p) => (p.type === 'tool_result' ? p.content : p.type === 'text' ? p.text : '')).join('\n');
    this.log.push(last);
    const parts = this.script(last, this.turn++);
    return { message: { role: 'assistant', parts }, stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 }, model: this.model };
  }
}
const call = (name: string, input: Record<string, unknown>): Part => ({ type: 'tool_call', id: `${name}_${Math.random().toString(36).slice(2, 7)}`, name, input });
const ref = (snapshot: string, label: string) => {
  const m = new RegExp(`\\[(e\\d+)\\][^\\n]*“${label}”`).exec(snapshot);
  if (!m) throw new Error(`no element “${label}” in snapshot:\n${snapshot.slice(0, 1500)}`);
  return m[1];
};

describe('browser operator end-to-end', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  beforeAll(async () => {
    site = await startSite({ '/studio': { body: STUDIO } });
  });
  afterAll(() => site.close());

  it('uploads a local file, fills metadata, asks before publishing, publishes and verifies the page state', async () => {
    const media = tmpDir('spidyy-media-');
    const video = path.join(media, 'my_latest_video.mp4');
    fs.writeFileSync(video, Buffer.alloc(10_000));
    let snap = '';
    const provider = new Scripted((last, turn) => {
      if (last.includes('Interactive elements')) snap = last;
      switch (turn) {
        case 0: return [call('browser_navigate', { url: `${site.url}/studio` })];
        case 1: return [call('browser_snapshot', {})];
        case 2: return [call('browser_upload_file', { ref: ref(snap, 'Select video file'), path: video })];
        case 3: return [call('browser_type', { ref: ref(snap, 'Title'), text: 'How Spidyy crawls the web' }), call('browser_type', { ref: ref(snap, 'Description'), text: 'A walkthrough.' }), call('browser_type', { ref: ref(snap, 'Tags'), text: 'ai, crawler' })];
        case 4: return [call('browser_type', { ref: ref(snap, 'Password'), text: 'hunter2' })]; // must be refused
        case 5: return [call('browser_click', { ref: ref(snap, 'Publish'), purpose: 'Publish the video' })]; // auto-detected as consequential
        default: return [call('finish', { summary: 'Published', verifications: [{ criterion: 'Video shows as published', check: { type: 'browser_page_contains', text: 'Published: How Spidyy crawls the web' } }, { criterion: 'File was uploaded', check: { type: 'browser_page_contains', text: 'Uploaded my_latest_video.mp4 (10000 bytes)' } }] })];
      }
    });
    const task = makeTask({ prompt: 'Upload this video and publish it', scope: { readDirs: [media], writeDirs: [], allowedDomains: [], allowDesktop: false, limits: { ...DEFAULT_SETTINGS.defaultLimits, maxResources: 3 } } });
    const env = setupGraph(task);
    const browser = new BrowserOperator(path.join(env.dir, 'profile'), path.join(env.dir, 'dl'), { headless: true });
    const frames: number[] = [];
    browser.onFrame(() => frames.push(Date.now()));
    const runner = new TaskRunner(task, { store: env.store, bus: env.bus, browser, desktop: new UnsupportedAdapter(), desktopLock: new Mutex(), provider, settings: DEFAULT_SETTINGS, dataDir: env.dir });
    const confirmations: string[] = [];
    env.bus.subscribe((e) => {
      if (e.type === 'confirm.request') {
        confirmations.push(e.request.title);
        setTimeout(() => runner.resolveConfirmation(e.request.id, true), 30);
      }
    });
    await runner.run();
    await browser.close();
    const t = env.store.getTask(task.id)!;
    expect(t.error).toBeNull();
    expect(t.status).toBe('completed');
    expect(confirmations).toEqual(['Click “Publish”']);
    expect(provider.log.some((l) => l.includes('Refusing to type into a password field'))).toBe(true);
    expect(provider.log.some((l) => l.includes('Field value verified'))).toBe(true);
    expect(frames.length).toBeGreaterThan(0); // live view frames were streamed
    // the visited page is part of the crawl graph
    expect(env.graph.nodes().some((n) => n.location === `${site.url}/studio` && n.status === 'explored')).toBe(true);
  });

  it('a rejected Publish is not performed', async () => {
    let snap = '';
    let rejectedSeen = false;
    const provider = new Scripted((last, turn) => {
      if (last.includes('Interactive elements')) snap = last;
      if (last.includes('REJECTED')) rejectedSeen = true;
      if (turn === 0) return [call('browser_navigate', { url: `${site.url}/studio` })];
      if (turn === 1) return [call('browser_snapshot', {})];
      if (turn === 2) return [call('browser_click', { ref: ref(snap, 'Publish'), purpose: 'Publish' })];
      return [call('finish', { summary: 'Not published', verifications: [{ criterion: 'Still draft', check: { type: 'browser_page_contains', text: 'Draft' } }] })];
    });
    const task = makeTask({ prompt: 'publish' });
    const env = setupGraph(task);
    const browser = new BrowserOperator(path.join(env.dir, 'profile'), path.join(env.dir, 'dl'), { headless: true });
    const runner = new TaskRunner(task, { store: env.store, bus: env.bus, browser, desktop: new UnsupportedAdapter(), desktopLock: new Mutex(), provider, settings: DEFAULT_SETTINGS, dataDir: env.dir });
    env.bus.subscribe((e) => e.type === 'confirm.request' && setTimeout(() => runner.resolveConfirmation(e.request.id, false), 30));
    await runner.run();
    await browser.close();
    expect(rejectedSeen).toBe(true);
    expect(env.store.getTask(task.id)!.status).toBe('completed');
  });
});
