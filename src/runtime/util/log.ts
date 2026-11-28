// Minimal structured logger. Writes JSON lines to stderr so stdout stays clean for the parent process.
type Level = 'debug' | 'info' | 'warn' | 'error';
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.SPIDYY_LOG_LEVEL as Level) || 'info'] ?? 20;

export function log(level: Level, msg: string, data?: Record<string, unknown>): void {
  if (order[level] < threshold) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(data || {}) });
  process.stderr.write(line + '\n');
}
export const logger = {
  debug: (m: string, d?: Record<string, unknown>) => log('debug', m, d),
  info: (m: string, d?: Record<string, unknown>) => log('info', m, d),
  warn: (m: string, d?: Record<string, unknown>) => log('warn', m, d),
  error: (m: string, d?: Record<string, unknown>) => log('error', m, d),
};
