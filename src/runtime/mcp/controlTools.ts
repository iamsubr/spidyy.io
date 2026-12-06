// Control tools: what Claude sees when Spidyy is added to Claude as an MCP server. Claude can hand
// Spidyy a task, watch it, steer it and read the result. It can NOT approve Spidyy's
// confirmations — publishing, sending, purchases and similar still wait for the user in the app.
import fs from 'node:fs';
import { z } from 'zod';
import { TERMINAL_STATUSES, type Task } from '../../shared/types';
import type { Command } from '../../shared/protocol';
import type { Store } from '../storage/db';
import type { McpTool, McpToolResult, McpToolset } from './httpServer';

interface ManagerLike {
  handle(cmd: Command): Promise<unknown>;
}

const runSchema = z.object({
  prompt: z.string().min(3).max(4000).describe('The outcome Spidyy should achieve, in plain language.'),
  allowed_domains: z.array(z.string()).max(30).optional().describe('Optional: keep the browser and crawler on these domains.'),
  mode: z.enum(['auto', 'general', 'social']).optional().describe("'social' applies Spidyy's social media intelligence directive; 'auto' detects it."),
  max_pages: z.number().int().min(1).max(1000).optional(),
  max_minutes: z.number().int().min(1).max(240).optional(),
  wait_seconds: z.number().int().min(0).max(600).optional().describe('Wait up to this long for the task to finish before returning (default 0: return immediately).'),
});
const idSchema = z.object({ task_id: z.string().min(1) });
const statusSchema = idSchema.extend({ wait_seconds: z.number().int().min(0).max(600).optional().describe('Wait up to this long for the task to finish or need the user.') });
const messageSchema = idSchema.extend({ text: z.string().min(1).max(4000) });
const listSchema = z.object({ limit: z.number().int().min(1).max(50).optional() });

const DEFS: { name: string; description: string; schema: z.ZodType }[] = [
  { name: 'spidyy_run_task', description: 'Start a Spidyy task: Spidyy plans, crawls and operates a visible Chrome tab (and permitted files/apps) on this computer, then verifies the result. Consequential actions wait for the user to approve inside the Spidyy app. Returns the task id and status.', schema: runSchema },
  { name: 'spidyy_task_status', description: 'Get a Spidyy task’s status, plan, latest activity and (when finished) its summary. Optionally wait for it to finish.', schema: statusSchema },
  { name: 'spidyy_get_report', description: 'Read the final report (markdown, with sources) of a finished Spidyy task.', schema: idSchema },
  { name: 'spidyy_send_message', description: 'Send an instruction to a running Spidyy task, or continue a finished one with a follow-up instruction.', schema: messageSchema },
  { name: 'spidyy_stop_task', description: 'Stop a running Spidyy task.', schema: idSchema },
  { name: 'spidyy_list_tasks', description: 'List recent Spidyy tasks with their status.', schema: listSchema },
];

const text = (t: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

export function controlToolset(manager: ManagerLike, store: Store): McpToolset {
  const brief = (t: Task) => `${t.id} · ${t.status} · ${t.prompt.slice(0, 120)}`;
  const describe = (t: Task) => {
    const acts = store.listActivity(t.id).slice(-15);
    const waiting = t.status === 'awaiting_confirmation' || t.status === 'awaiting_permission';
    return [
      `Task ${t.id}: ${t.status}${t.model ? ` (${t.model})` : ''}`,
      `Objective: ${t.prompt}`,
      t.plan ? `Plan:\n${t.plan.steps.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join('\n')}` : '',
      waiting ? 'Spidyy is waiting for the user to approve or answer something in the Spidyy app.' : '',
      acts.length ? `Recent activity:\n${acts.map((a) => `- ${a.kind}: ${a.title}${a.detail ? ` — ${a.detail.slice(0, 200)}` : ''}`).join('\n')}` : '',
      t.summary ? `Summary: ${t.summary}` : '',
      t.error ? `Error: ${t.error}` : '',
      t.reportPath ? 'A report is available: call spidyy_get_report.' : '',
    ].filter(Boolean).join('\n\n');
  };
  const waitFor = async (id: string, seconds: number) => {
    const until = Date.now() + seconds * 1000;
    let t = store.getTask(id);
    while (t && Date.now() < until && !TERMINAL_STATUSES.includes(t.status) && t.status !== 'awaiting_confirmation' && t.status !== 'awaiting_permission') {
      await new Promise((r) => setTimeout(r, 1500));
      t = store.getTask(id);
    }
    return t;
  };

  return {
    tools(): McpTool[] {
      return DEFS.map((d) => {
        const schema = z.toJSONSchema(d.schema, { target: 'draft-7' }) as Record<string, unknown>;
        delete schema.$schema;
        return { name: d.name, description: d.description, inputSchema: schema };
      });
    },
    async call(name, input): Promise<McpToolResult> {
      const def = DEFS.find((d) => d.name === name);
      if (!def) return text(`Unknown tool ${name}`, true);
      const parsed = def.schema.safeParse(input);
      if (!parsed.success) return text(`Invalid input: ${parsed.error.message}`, true);
      const a = parsed.data as Record<string, unknown>;
      switch (name) {
        case 'spidyy_run_task': {
          const i = a as unknown as z.infer<typeof runSchema>;
          const task = (await manager.handle({
            type: 'task.create',
            prompt: i.prompt,
            readDirs: [],
            writeDirs: [],
            allowedDomains: i.allowed_domains || [],
            allowDesktop: false,
            mode: i.mode || 'auto',
            limits: { ...(i.max_pages ? { maxResources: i.max_pages } : {}), ...(i.max_minutes ? { maxMinutes: i.max_minutes } : {}) },
          })) as Task;
          const t = i.wait_seconds ? await waitFor(task.id, i.wait_seconds) : task;
          return text(`Started Spidyy task ${task.id}. Watch it live in the Spidyy app.\n\n${describe(t || task)}`);
        }
        case 'spidyy_task_status': {
          const i = a as unknown as z.infer<typeof statusSchema>;
          const t = i.wait_seconds ? await waitFor(i.task_id, i.wait_seconds) : store.getTask(i.task_id);
          return t ? text(describe(t)) : text(`No task ${i.task_id}`, true);
        }
        case 'spidyy_get_report': {
          const t = store.getTask((a as { task_id: string }).task_id);
          if (!t) return text('No such task', true);
          if (!t.reportPath || !fs.existsSync(t.reportPath)) return text(`No report yet (status: ${t.status}).${t.summary ? `\nSummary: ${t.summary}` : ''}`);
          return text(fs.readFileSync(t.reportPath, 'utf8').slice(0, 60000));
        }
        case 'spidyy_send_message': {
          const i = a as unknown as z.infer<typeof messageSchema>;
          await manager.handle({ type: 'task.message', taskId: i.task_id, text: i.text });
          return text('Sent to Spidyy.');
        }
        case 'spidyy_stop_task':
          await manager.handle({ type: 'task.stop', taskId: (a as { task_id: string }).task_id });
          return text('Stopped.');
        case 'spidyy_list_tasks': {
          const tasks = store.listTasks((a as { limit?: number }).limit || 15);
          return text(tasks.length ? tasks.map(brief).join('\n') : 'No tasks yet.');
        }
      }
      return text(`Unhandled tool ${name}`, true);
    },
  };
}
