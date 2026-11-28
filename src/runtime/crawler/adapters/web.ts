// WebCrawlerAdapter: fetches a resource politely (robots.txt, timeouts, byte caps), parses it and
// falls back to headless rendering when the page is JavaScript-rendered.
import { parseHtml, parsePdfBuffer, type ParsedDocument } from './document';

export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Spidyy/0.1';

export interface FetchedResource extends ParsedDocument {
  /** Raw HTML as fetched/rendered (kept so the knowledge engine can preserve original evidence). */
  html?: string;
  finalUrl: string;
  status: number;
  contentType: string;
  bytes: number;
  rendered: boolean;
  description?: string;
}

export class WebFetchError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly blocked = false) {
    super(message);
  }
}

type Renderer = (url: string) => Promise<{ html: string; finalUrl: string; status: number | null }>;

const robotsCache = new Map<string, Promise<string[]>>();

async function disallowedPaths(origin: string): Promise<string[]> {
  if (!robotsCache.has(origin)) {
    robotsCache.set(
      origin,
      (async () => {
        try {
          const res = await fetch(origin + '/robots.txt', { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(6000) });
          if (!res.ok) return [];
          const txt = (await res.text()).slice(0, 200_000);
          const rules: string[] = [];
          let applies = false;
          for (const raw of txt.split('\n')) {
            const line = raw.replace(/#.*/, '').trim();
            const m = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
            if (!m) continue;
            const k = m[1].toLowerCase();
            if (k === 'user-agent') applies = m[2].trim() === '*' || /spidyy/i.test(m[2]);
            else if (k === 'disallow' && applies && m[2].trim()) rules.push(m[2].trim());
          }
          return rules;
        } catch {
          return [];
        }
      })(),
    );
  }
  return robotsCache.get(origin)!;
}

export async function robotsAllows(url: string): Promise<boolean> {
  const u = new URL(url);
  const rules = await disallowedPaths(u.origin);
  const p = u.pathname + u.search;
  return !rules.some((r) => {
    const rx = new RegExp('^' + r.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    return rx.test(p);
  });
}

export async function fetchResource(url: string, opts: { maxBytes: number; render?: Renderer; signal?: AbortSignal }): Promise<FetchedResource> {
  if (!(await robotsAllows(url))) throw new WebFetchError('disallowed by robots.txt', false, true);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8', 'accept-language': 'en' },
      redirect: 'follow',
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new WebFetchError(`network error: ${(e as Error).message}`, true);
  }
  if (res.status === 401 || res.status === 403) throw new WebFetchError(`access denied (${res.status}) — not bypassing`, false, true);
  if (res.status === 429) throw new WebFetchError('rate limited (429)', true);
  if (res.status >= 500) throw new WebFetchError(`server error ${res.status}`, true);
  if (res.status >= 400) throw new WebFetchError(`HTTP ${res.status}`, false);

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const len = Number(res.headers.get('content-length') || 0);
  if (len && len > opts.maxBytes) throw new WebFetchError(`resource too large (${len} bytes)`, false);
  const buf = await readCapped(res, opts.maxBytes);
  const finalUrl = res.url || url;

  if (contentType.includes('application/pdf') || /\.pdf(\?|$)/i.test(finalUrl)) {
    const doc = await parsePdfBuffer(buf);
    return { ...doc, finalUrl, status: res.status, contentType, bytes: buf.byteLength, rendered: false };
  }
  if (contentType.startsWith('text/plain') || contentType.includes('markdown')) {
    const text = new TextDecoder().decode(buf);
    return { text, headings: [], links: [], format: 'text', truncated: false, finalUrl, status: res.status, contentType, bytes: buf.byteLength, rendered: false };
  }
  if (!contentType.includes('html') && contentType) {
    throw new WebFetchError(`unsupported content type ${contentType}`, false);
  }
  let html = new TextDecoder().decode(buf);
  let parsed = parseHtml(html, finalUrl);
  let rendered = false;
  const scriptHeavy = (html.match(/<script/gi) || []).length > 5;
  if (opts.render && parsed.text.length < 600 && scriptHeavy) {
    try {
      const r = await opts.render(finalUrl);
      html = r.html;
      parsed = parseHtml(html, r.finalUrl);
      rendered = true;
    } catch {
      /* keep static parse */
    }
  }
  return { ...parsed, html, finalUrl, status: res.status, contentType, bytes: buf.byteLength, rendered };
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new WebFetchError(`resource exceeded ${maxBytes} bytes`, false);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}
