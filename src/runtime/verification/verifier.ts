// Verification engine: success criteria are checked against the real state of the world
// (filesystem, browser, evidence graph, or the user) before a task can be marked completed.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { TaskGraph } from '../crawler/graph';
import type { BrowserOperator } from '../computer/browser/browserOperator';
import { canonicalUrl } from '../crawler/relevance';

export const checkSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('file_exists'), path: z.string(), min_bytes: z.number().int().min(0).optional() }),
  z.object({ type: z.literal('file_absent'), path: z.string() }),
  z.object({ type: z.literal('dir_contains'), path: z.string(), names: z.array(z.string()).min(1) }),
  z.object({ type: z.literal('file_contains'), path: z.string(), text: z.string().min(1) }),
  z.object({ type: z.literal('browser_url_contains'), text: z.string().min(1) }),
  z.object({ type: z.literal('browser_page_contains'), text: z.string().min(1) }),
  z.object({ type: z.literal('report_sources_explored'), min_sources: z.number().int().min(1).default(2) }),
  z.object({ type: z.literal('user_confirms'), question: z.string().min(5) }),
]);
export type Check = z.infer<typeof checkSchema>;

export interface CheckResult {
  criterion: string;
  check: Check;
  passed: boolean;
  detail: string;
}

export interface VerifierDeps {
  graph: TaskGraph;
  browser: BrowserOperator;
  canRead: (p: string) => boolean;
  askUser: (question: string) => Promise<boolean>;
}

export function urlsIn(markdown: string): string[] {
  return [...new Set((markdown.match(/https?:\/\/[^\s)\]>"'`]+/g) || []).map((u) => u.replace(/[.,;:]+$/, '')))];
}

export async function runCheck(criterion: string, check: Check, deps: VerifierDeps, report: string | null): Promise<CheckResult> {
  const r = (passed: boolean, detail: string): CheckResult => ({ criterion, check, passed, detail });
  switch (check.type) {
    case 'file_exists': {
      if (!deps.canRead(check.path)) return r(false, `not permitted to inspect ${check.path}`);
      if (!fs.existsSync(check.path)) return r(false, `${check.path} does not exist`);
      const size = fs.statSync(check.path).size;
      return size >= (check.min_bytes ?? 1) ? r(true, `${check.path} exists (${size} bytes)`) : r(false, `${check.path} is only ${size} bytes`);
    }
    case 'file_absent':
      if (!deps.canRead(path.dirname(check.path))) return r(false, `not permitted to inspect ${check.path}`);
      return fs.existsSync(check.path) ? r(false, `${check.path} still exists`) : r(true, `${check.path} is gone`);
    case 'dir_contains': {
      if (!deps.canRead(check.path)) return r(false, `not permitted to inspect ${check.path}`);
      if (!fs.existsSync(check.path)) return r(false, `${check.path} does not exist`);
      const names = new Set(fs.readdirSync(check.path));
      const missing = check.names.filter((n) => !names.has(n));
      return missing.length ? r(false, `missing: ${missing.join(', ')}`) : r(true, `contains ${check.names.length} expected entries`);
    }
    case 'file_contains': {
      if (!deps.canRead(check.path) || !fs.existsSync(check.path)) return r(false, `cannot read ${check.path}`);
      const txt = fs.readFileSync(check.path, 'utf8');
      return txt.includes(check.text) ? r(true, `found text in ${path.basename(check.path)}`) : r(false, `text not found in ${check.path}`);
    }
    case 'browser_url_contains': {
      const url = await deps.browser.currentUrl();
      return url && url.includes(check.text) ? r(true, `browser is at ${url}`) : r(false, `browser is at ${url || '(no page)'}`);
    }
    case 'browser_page_contains': {
      if (!deps.browser.isOpen()) return r(false, 'browser not open');
      const text = await deps.browser.pageText();
      return text.toLowerCase().includes(check.text.toLowerCase()) ? r(true, `page shows “${check.text}”`) : r(false, `page does not show “${check.text}”`);
    }
    case 'report_sources_explored': {
      if (!report) return r(false, 'no report produced');
      const explored = new Set(
        deps.graph
          .nodes()
          .filter((n) => n.status === 'explored' && n.location)
          .flatMap((n) => [n.location!, String(n.meta.finalUrl || '')])
          .map((u) => canonicalUrl(u) || u),
      );
      const cited = urlsIn(report).map((u) => canonicalUrl(u) || u);
      const grounded = cited.filter((u) => explored.has(u));
      const ungrounded = cited.filter((u) => !explored.has(u));
      const ok = grounded.length >= check.min_sources;
      return r(ok, `${grounded.length} cited sources were actually explored${ungrounded.length ? `; ${ungrounded.length} cited URLs were not explored: ${ungrounded.slice(0, 3).join(', ')}` : ''}`);
    }
    case 'user_confirms': {
      const ok = await deps.askUser(check.question);
      return r(ok, ok ? 'user confirmed' : 'user did not confirm');
    }
  }
}
