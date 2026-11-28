import type { TaskStatus } from '../shared/types';

export const statusText: Record<TaskStatus, string> = {
  created: 'Created', analysing: 'Analysing', planning: 'Planning', awaiting_permission: 'Needs permission', ready: 'Queued', running: 'Running',
  paused: 'Paused', awaiting_confirmation: 'Waiting for you', verifying: 'Verifying', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
};

export const isActive = (s: TaskStatus) => !['completed', 'failed', 'cancelled'].includes(s);

export function ago(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
}

export const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function host(u: string | null): string {
  if (!u) return '';
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return u.split('/').slice(-1)[0];
  }
}
