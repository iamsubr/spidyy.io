// Client state store fed exclusively by runtime events over the WebSocket.
import { useSyncExternalStore } from 'react';
import type { Command, ServerEvent, SystemPermissions, TaskSnapshot } from '../shared/protocol';
import type { Activity, AppSettings, Capability, ConfirmationRequest, Evidence, GraphEdge, GraphNode, LiveFrame, Task } from '../shared/types';
import { bridge } from './bridge';

export interface TaskView {
  task: Task;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
  evidence: Evidence[];
  activity: Activity[];
  confirmations: ConfirmationRequest[];
  report: string | null;
  version: number;
}

export interface State {
  connected: boolean;
  connectionError: string | null;
  tasks: Task[];
  selectedId: string | null;
  view: TaskView | null;
  frame: LiveFrame | null;
  settings: AppSettings | null;
  providers: { anthropic: boolean; openai: boolean; gemini: boolean };
  permissions: SystemPermissions | null;
  capabilities: Capability[];
  page: 'home' | 'task' | 'settings' | 'knowledge';
  toast: string | null;
}

let state: State = {
  connected: false,
  connectionError: null,
  tasks: [],
  selectedId: null,
  view: null,
  frame: null,
  settings: null,
  providers: { anthropic: false, openai: false, gemini: false },
  permissions: null,
  capabilities: [],
  page: 'home',
  toast: null,
};
const listeners = new Set<() => void>();
const set = (patch: Partial<State> | ((s: State) => Partial<State>)) => {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  listeners.forEach((l) => l());
};
export const getState = () => state;
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => sel(state));
}

let ws: WebSocket | null = null;
let seq = 0;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

export function send<T = unknown>(command: Command): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('Not connected to the Spidyy runtime'));
    const requestId = `r${++seq}`;
    pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject });
    ws.send(JSON.stringify({ requestId, command }));
  });
}

export function toast(msg: string) {
  set({ toast: msg });
  setTimeout(() => getState().toast === msg && set({ toast: null }), 4000);
}

export async function act(command: Command): Promise<unknown> {
  try {
    return await send(command);
  } catch (e) {
    toast((e as Error).message);
    throw e;
  }
}

function toView(s: TaskSnapshot): TaskView {
  return {
    task: s.task,
    nodes: new Map(s.nodes.map((n) => [n.id, n])),
    edges: new Map(s.edges.map((e) => [e.id, e])),
    evidence: s.evidence,
    activity: s.activity,
    confirmations: s.confirmations,
    report: s.report,
    version: 0,
  };
}

function patchView(taskId: string, fn: (v: TaskView) => void) {
  const v = state.view;
  if (!v || v.task.id !== taskId) return;
  fn(v);
  set({ view: { ...v, version: v.version + 1 } });
}

function onEvent(ev: ServerEvent) {
  switch (ev.type) {
    case 'hello':
      set({ providers: ev.providers });
      break;
    case 'ack':
    case 'error': {
      const p = ev.requestId ? pending.get(ev.requestId) : undefined;
      if (p) {
        pending.delete(ev.requestId!);
        if (ev.type === 'ack') p.resolve(ev.data);
        else p.reject(new Error(ev.message));
      } else if (ev.type === 'error') toast(ev.message);
      break;
    }
    case 'task.updated':
      // A newly created task opens its workspace automatically when you're on the home screen.
      if (ev.task.status === 'created' && state.page === 'home' && !state.tasks.some((t) => t.id === ev.task.id)) setTimeout(() => selectTask(ev.task.id), 0);
      set((s) => {
        const tasks = [ev.task, ...s.tasks.filter((t) => t.id !== ev.task.id)].sort((a, b) => b.createdAt - a.createdAt);
        return { tasks };
      });
      patchView(ev.task.id, (v) => (v.task = ev.task));
      break;
    case 'task.deleted':
      set((s) => ({ tasks: s.tasks.filter((t) => t.id !== ev.taskId), ...(s.selectedId === ev.taskId ? { selectedId: null, view: null, page: 'home' as const } : {}) }));
      break;
    case 'node.upsert':
      patchView(ev.node.taskId, (v) => v.nodes.set(ev.node.id, ev.node));
      break;
    case 'edge.add':
      patchView(ev.edge.taskId, (v) => v.edges.set(ev.edge.id, ev.edge));
      break;
    case 'evidence.add':
      patchView(ev.evidence.taskId, (v) => {
        if (!v.evidence.some((e) => e.id === ev.evidence.id)) v.evidence = [...v.evidence, ev.evidence];
      });
      break;
    case 'activity':
      patchView(ev.activity.taskId, (v) => (v.activity = [...v.activity.slice(-1500), ev.activity]));
      break;
    case 'confirm.request':
      patchView(ev.request.taskId, (v) => (v.confirmations = [...v.confirmations, ev.request]));
      break;
    case 'confirm.resolved':
      patchView(ev.request.taskId, (v) => (v.confirmations = v.confirmations.map((c) => (c.id === ev.request.id ? ev.request : c))));
      break;
    case 'frame':
      if (ev.frame.taskId === state.selectedId) set({ frame: ev.frame });
      break;
    case 'report':
      patchView(ev.taskId, (v) => (v.report = ev.markdown));
      break;
    case 'settings':
      set({ settings: ev.settings, providers: ev.providers });
      break;
    default:
      break;
  }
}

export async function connect() {
  const conn = await bridge.connection();
  if (!conn) {
    set({ connectionError: 'No runtime connection available. Start the app with `npm start`.' });
    return;
  }
  ws = new WebSocket(`ws://127.0.0.1:${conn.port}/?token=${encodeURIComponent(conn.token)}`);
  ws.onopen = async () => {
    set({ connected: true, connectionError: null });
    const [tasks, settings, capabilities, permissions] = await Promise.all([
      send<Task[]>({ type: 'task.list' }),
      send<AppSettings>({ type: 'settings.get' }),
      send<Capability[]>({ type: 'capabilities.get' }),
      send<SystemPermissions>({ type: 'system.permissions' }).catch(() => null),
    ]);
    set({ tasks, settings, capabilities, permissions });
    if (state.selectedId) selectTask(state.selectedId);
  };
  ws.onmessage = (m) => onEvent(JSON.parse(m.data));
  ws.onclose = () => {
    set({ connected: false });
    for (const p of pending.values()) p.reject(new Error('connection closed'));
    pending.clear();
    setTimeout(connect, 1500);
  };
}

export async function selectTask(id: string) {
  set({ selectedId: id, page: 'task', frame: state.selectedId === id ? state.frame : null });
  const snap = await send<TaskSnapshot | null>({ type: 'task.get', taskId: id });
  if (snap && state.selectedId === id) set({ view: toView(snap) });
}

export function goHome() {
  set({ page: 'home', selectedId: null, view: null, frame: null });
}
export function goSettings() {
  set({ page: 'settings' });
}
export function goKnowledge() {
  set({ page: 'knowledge', selectedId: null, view: null, frame: null });
}
export function setPermissions(p: SystemPermissions) {
  set({ permissions: p });
}
export function setProviders(p: { anthropic: boolean; openai: boolean; gemini: boolean }) {
  set({ providers: p });
}
