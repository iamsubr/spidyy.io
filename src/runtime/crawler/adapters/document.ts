// DocumentDiscoveryAdapter: local parsers for common document formats.
// Text formats are read directly; Office/RTF via macOS `textutil`; PDF via unpdf (pdf.js).
// OCR is not implemented (scanned PDFs return little text and are reported as such).
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as cheerio from 'cheerio';
import { extractText, getDocumentProxy } from 'unpdf';

const exec = promisify(execFile);

export const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.log', '.ini', '.toml', '.srt', '.vtt', '.ts', '.tsx', '.js', '.py', '.swift', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.sh', '.css', '.sql']);
export const HTML_EXT = new Set(['.html', '.htm']);
export const TEXTUTIL_EXT = new Set(['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.wordml', '.webarchive']);
export const PDF_EXT = new Set(['.pdf']);
export const MEDIA_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.mp3', '.wav', '.m4a', '.aac', '.flac']);
export const PROJECT_EXT = new Set(['.prproj', '.fcpbundle', '.fcpxml', '.drp', '.aep', '.veg', '.kdenlive', '.mlt', '.imovielibrary', '.camproj', '.tscproj', '.drt', '.otio']);

export interface ParsedDocument {
  text: string;
  title?: string;
  headings: string[];
  links: { href: string; text: string }[];
  format: string;
  truncated: boolean;
  note?: string;
}

const MAX_TEXT = 400_000;

export function urlsInText(text: string): string[] {
  return [...new Set(text.match(/https?:\/\/[^\s<>"')\]]+/g) || [])].slice(0, 200);
}

export function parseHtml(html: string, baseUrl?: string): ParsedDocument & { description?: string } {
  const $ = cheerio.load(html);
  const title = $('title').first().text().trim() || $('h1').first().text().trim();
  const description = $('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content');
  const links: { href: string; text: string }[] = [];
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel):/i.test(href)) return;
    let abs = href;
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    const text = ($(el).text() || $(el).attr('aria-label') || $(el).attr('title') || '').replace(/\s+/g, ' ').trim();
    links.push({ href: abs, text: text.slice(0, 160) });
  });
  const headings = $('h1,h2,h3')
    .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .filter(Boolean)
    .slice(0, 60);
  $('script,style,noscript,svg,iframe,template,nav,footer,header [role=navigation]').remove();
  const root = $('main').length ? $('main') : $('article').length ? $('article') : $('body');
  // Preserve block structure so passages can be split later.
  root.find('p,li,h1,h2,h3,h4,h5,h6,tr,div,section,br,td,th,dd,dt,blockquote,pre').each((_, el) => {
    $(el).append('\n');
  });
  let text = root.text().replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const truncated = text.length > MAX_TEXT;
  if (truncated) text = text.slice(0, MAX_TEXT);
  return { text, title, description, headings, links, format: 'html', truncated };
}

export async function parseFile(filePath: string, maxBytes = 25 * 1024 * 1024): Promise<ParsedDocument> {
  const ext = path.extname(filePath).toLowerCase();
  const stat = await fs.stat(filePath);
  if (stat.size > maxBytes) {
    return { text: '', headings: [], links: [], format: ext, truncated: true, note: `file too large to parse (${stat.size} bytes)` };
  }
  if (TEXT_EXT.has(ext)) {
    let text = await fs.readFile(filePath, 'utf8');
    const truncated = text.length > MAX_TEXT;
    if (truncated) text = text.slice(0, MAX_TEXT);
    const headings = ext === '.md' || ext === '.markdown' ? (text.match(/^#{1,3} .+$/gm) || []).map((h) => h.replace(/^#+ /, '')) : [];
    return { text, headings, links: urlsInText(text).map((href) => ({ href, text: '' })), format: ext.slice(1), truncated };
  }
  if (HTML_EXT.has(ext)) {
    const html = await fs.readFile(filePath, 'utf8');
    return parseHtml(html, 'file://' + filePath);
  }
  if (TEXTUTIL_EXT.has(ext)) {
    if (process.platform !== 'darwin') return { text: '', headings: [], links: [], format: ext, truncated: false, note: 'Office parsing currently uses macOS textutil' };
    const { stdout } = await exec('textutil', ['-convert', 'txt', '-stdout', filePath], { maxBuffer: 50 * 1024 * 1024, timeout: 30000 });
    const text = stdout.slice(0, MAX_TEXT);
    return { text, headings: [], links: urlsInText(text).map((href) => ({ href, text: '' })), format: ext.slice(1), truncated: stdout.length > MAX_TEXT };
  }
  if (PDF_EXT.has(ext)) {
    const buf = await fs.readFile(filePath);
    return parsePdfBuffer(new Uint8Array(buf));
  }
  return { text: '', headings: [], links: [], format: ext.slice(1) || 'unknown', truncated: false, note: 'binary or unsupported format — metadata only' };
}

export async function parsePdfBuffer(data: Uint8Array): Promise<ParsedDocument> {
  const pdf = await getDocumentProxy(data);
  const { text } = await extractText(pdf, { mergePages: true });
  const t = String(text || '');
  const note = t.trim().length < 50 ? 'little or no extractable text (may be scanned; OCR not implemented)' : undefined;
  return { text: t.slice(0, MAX_TEXT), headings: [], links: urlsInText(t).map((href) => ({ href, text: '' })), format: 'pdf', truncated: t.length > MAX_TEXT, note };
}

/** macOS Spotlight metadata (duration, dimensions, codecs, authors, …). */
export async function spotlightMetadata(filePath: string): Promise<Record<string, string>> {
  if (process.platform !== 'darwin') return {};
  try {
    const { stdout } = await exec('mdls', [filePath], { timeout: 8000 });
    const out: Record<string, string> = {};
    const wanted = /^(kMDItemDurationSeconds|kMDItemPixelWidth|kMDItemPixelHeight|kMDItemCodecs|kMDItemTitle|kMDItemAuthors|kMDItemContentType|kMDItemContentCreationDate|kMDItemCreator|kMDItemNumberOfPages|kMDItemAudioChannelCount|kMDItemVideoBitRate|kMDItemWhereFroms|kMDItemKind)$/;
    let key = '';
    for (const line of stdout.split('\n')) {
      const m = line.match(/^(\w+)\s*=\s*(.*)$/);
      if (m) {
        key = m[1];
        if (wanted.test(key)) out[key] = m[2].trim();
      } else if (key && wanted.test(key) && line.trim()) {
        out[key] += ' ' + line.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}
