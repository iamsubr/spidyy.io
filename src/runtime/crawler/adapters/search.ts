// BrowserDiscoveryAdapter — web search through the visible, user-facing browser.
// No search API is used: Spidyy opens a search engine like a person would and reads the results.
// CAPTCHAs / bot checks are never bypassed; they are reported so the user can take over.
import * as cheerio from 'cheerio';
import type { BrowserOperator } from '../../computer/browser/browserOperator';

export interface SearchResult {
  url: string;
  title: string;
  snippet: string;
  rank: number;
  engine: string;
}

function decodeBing(href: string): string {
  try {
    const u = new URL(href);
    if (u.hostname.endsWith('bing.com') && u.pathname.startsWith('/ck/')) {
      const raw = u.searchParams.get('u') || '';
      if (raw.startsWith('a1')) {
        const b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        return Buffer.from(b64, 'base64').toString('utf8');
      }
    }
  } catch {
    /* ignore */
  }
  return href;
}

function decodeDdg(href: string): string {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) return decodeURIComponent(uddg);
    return u.toString();
  } catch {
    return href;
  }
}

export function parseBing(html: string): SearchResult[] {
  const $ = cheerio.load(html);
  const out: SearchResult[] = [];
  $('li.b_algo').each((i, el) => {
    const a = $(el).find('h2 a').first();
    const href = a.attr('href');
    if (!href) return;
    out.push({ url: decodeBing(href), title: a.text().trim(), snippet: $(el).find('.b_caption p, p').first().text().trim().slice(0, 300), rank: i + 1, engine: 'bing' });
  });
  return out;
}

export function parseDdg(html: string): SearchResult[] {
  const $ = cheerio.load(html);
  const out: SearchResult[] = [];
  $('.result').each((i, el) => {
    const a = $(el).find('a.result__a').first();
    const href = a.attr('href');
    if (!href) return;
    out.push({ url: decodeDdg(href), title: a.text().trim(), snippet: $(el).find('.result__snippet').text().trim().slice(0, 300), rank: i + 1, engine: 'duckduckgo' });
  });
  return out;
}

export class SearchBlockedError extends Error {}

export async function browserSearch(browser: BrowserOperator, query: string): Promise<SearchResult[]> {
  const engines: { name: string; url: string; parse: (h: string) => SearchResult[] }[] = [
    { name: 'bing', url: `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en`, parse: parseBing },
    { name: 'duckduckgo', url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, parse: parseDdg },
  ];
  let blocked = false;
  for (const e of engines) {
    await browser.navigate(e.url);
    const snap = await browser.snapshot();
    if (snap.captchaSuspected) {
      blocked = true;
      continue;
    }
    const results = e.parse(await browser.html()).filter((r) => /^https?:/.test(r.url));
    if (results.length) return results.slice(0, 10);
  }
  if (blocked) throw new SearchBlockedError('Search engines are showing a human-verification check. Spidyy will not bypass it — take control and complete it, or provide start URLs.');
  return [];
}
