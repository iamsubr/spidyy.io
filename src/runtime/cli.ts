// Headless CLI for development and end-to-end testing: runs one task in-process and streams
// activity to the terminal. Confirmations are asked on stdin (or rejected with --reject-all).
//   node dist/runtime/cli.js "objective" [--dir PATH]... [--write PATH]... [--domain d]... [--max N] [--minutes M] [--desktop]
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { startRuntime } from './server';
import { TERMINAL_STATUSES } from '../shared/types';

async function main() {
  const argv = process.argv.slice(2);
  const take = (flag: string) => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) if (argv[i] === flag && argv[i + 1]) out.push(argv.splice(i, 2)[1]), i--;
    return out;
  };
  const dirs = take('--dir');
  const writes = take('--write');
  const domains = take('--domain');
  const max = take('--max')[0];
  const minutes = take('--minutes')[0];
  const depth = take('--depth')[0];
  const desktop = argv.includes('--desktop');
  const mode = argv.includes('--social') ? 'social' as const : argv.includes('--general') ? 'general' as const : 'auto' as const;
  const rejectAll = argv.includes('--reject-all');
  const approveAll = argv.includes('--approve-all');
  const prompt = argv.filter((a) => !a.startsWith('--')).join(' ');
  if (!prompt) throw new Error('usage: cli "objective" [--dir PATH] [--write PATH] [--domain d] [--max N] [--minutes M] [--social|--general]');

  const rt = await startRuntime({
    dataDir: process.env.SPIDYY_DATA_DIR || path.join(os.tmpdir(), 'spidyy-cli'),
    port: 0,
    token: 'cli',
    helperPath: process.env.SPIDYY_HELPER || path.join(__dirname, '..', 'native', 'spidyy-helper'),
    secrets: { anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY, gemini: process.env.GEMINI_API_KEY },
  });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let taskId = '';
  rt.bus.subscribe(async (ev) => {
    if (ev.type === 'activity' && ev.activity.taskId === taskId) {
      const a = ev.activity;
      console.log(`[${a.kind}] ${a.title}${a.detail ? ' — ' + a.detail.replace(/\n/g, ' | ').slice(0, 220) : ''}`);
    }
    if (ev.type === 'confirm.request' && ev.request.taskId === taskId) {
      const r = ev.request;
      let ok = approveAll;
      if (!rejectAll && !approveAll) ok = /^y/i.test(await rl.question(`\n>>> APPROVE? ${r.title}\n${r.detail}\n${(r.items || []).join('\n')}\n[y/N] `));
      await rt.manager.handle({ type: 'confirm.resolve', confirmationId: r.id, approved: ok });
    }
  });
  const task = rt.manager.createTask({
    type: 'task.create', prompt, readDirs: dirs, writeDirs: writes, allowedDomains: domains, allowDesktop: desktop, mode,
    limits: { ...(max ? { maxResources: Number(max) } : {}), ...(minutes ? { maxMinutes: Number(minutes) } : {}), ...(depth ? { maxDepth: Number(depth) } : {}) },
  });
  taskId = task.id;
  console.log(`task ${taskId} — data in ${rt.store.dataDir}`);
  await new Promise<void>((resolve) => {
    const iv = setInterval(() => {
      const t = rt.store.getTask(taskId);
      if (t && TERMINAL_STATUSES.includes(t.status)) {
        clearInterval(iv);
        resolve();
      }
    }, 500);
  });
  const snap = rt.manager.snapshot(taskId)!;
  const counts: Record<string, number> = {};
  for (const n of snap.nodes) counts[`${n.kind}:${n.status}`] = (counts[`${n.kind}:${n.status}`] || 0) + 1;
  console.log('\nRESULT', JSON.stringify({ status: snap.task.status, error: snap.task.error, nodes: snap.nodes.length, edges: snap.edges.length, evidence: snap.evidence.length, counts, report: snap.task.reportPath }, null, 1));
  rl.close();
  await rt.shutdown();
  process.exit(snap.task.status === 'completed' ? 0 : 1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
