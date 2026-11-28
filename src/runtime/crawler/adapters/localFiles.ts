// LocalFileCrawlerAdapter: explores user-authorised folders, publishing folders/files into the
// same frontier graph as web resources, with metadata and (for supported formats) content.
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TaskGraph } from '../graph';
import type { PathGuard } from '../../permissions/pathGuard';
import { MEDIA_EXT, PDF_EXT, PROJECT_EXT, TEXTUTIL_EXT, TEXT_EXT, HTML_EXT, parseFile, spotlightMetadata } from './document';
import { rankPassages, tokenize } from '../relevance';

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.Trash', 'Library', '.cache', '.npm', 'DerivedData', '.venv', 'venv']);

export type FileCategory = 'video' | 'audio' | 'image' | 'document' | 'project' | 'code' | 'archive' | 'other';

export function categorize(file: string): FileCategory {
  const ext = path.extname(file).toLowerCase();
  if (PROJECT_EXT.has(ext)) return 'project';
  if (['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm'].includes(ext)) return 'video';
  if (MEDIA_EXT.has(ext)) return 'audio';
  if (['.png', '.jpg', '.jpeg', '.gif', '.heic', '.webp', '.tiff', '.psd', '.svg'].includes(ext)) return 'image';
  if (PDF_EXT.has(ext) || TEXTUTIL_EXT.has(ext) || ['.txt', '.md', '.pptx', '.key', '.pages', '.xlsx', '.numbers', '.csv'].includes(ext) || HTML_EXT.has(ext)) return 'document';
  if (TEXT_EXT.has(ext)) return 'code';
  if (['.zip', '.tar', '.gz', '.7z', '.rar', '.dmg'].includes(ext)) return 'archive';
  return 'other';
}

export interface FileEntry {
  path: string;
  name: string;
  size: number;
  mtime: number;
  category: FileCategory;
  nodeId: string;
  relevance: number;
}

export interface LocalCrawlOptions {
  maxFiles: number;
  maxDepth: number;
  keywords: string[];
  parseContents: boolean;
  signal?: AbortSignal;
  onProgress?: (n: number) => void;
}

export async function crawlLocal(root: string, guard: PathGuard, graph: TaskGraph, opts: LocalCrawlOptions): Promise<FileEntry[]> {
  const start = guard.assertRead(root);
  const files: FileEntry[] = [];
  const rootId = graph.nodeIdFor('folder', start);
  graph.ensure({ id: rootId, kind: 'folder', label: path.basename(start) || start, location: start, status: 'exploring', depth: 0, score: 0.8, parentId: null, discoverySource: 'local', reason: 'authorised folder' });
  const queue: { dir: string; depth: number; id: string }[] = [{ dir: start, depth: 0, id: rootId }];
  const kw = new Set(opts.keywords);

  while (queue.length && files.length < opts.maxFiles) {
    if (opts.signal?.aborted) break;
    const { dir, depth, id } = queue.shift()!;
    graph.patch(id, { status: 'exploring' });
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      graph.patch(id, { status: 'failed', error: (e as Error).message });
      continue;
    }
    for (const ent of entries) {
      if (files.length >= opts.maxFiles) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const isBundle = ent.isDirectory() && PROJECT_EXT.has(path.extname(ent.name).toLowerCase());
      if (ent.isDirectory() && !isBundle) {
        if (SKIP_DIRS.has(ent.name)) continue;
        const cid = graph.nodeIdFor('folder', full);
        const nameHits = tokenize(ent.name).filter((t) => kw.has(t)).length;
        graph.ensure({ id: cid, kind: 'folder', label: ent.name, location: full, status: depth + 1 <= opts.maxDepth ? 'queued' : 'skipped', depth: depth + 1, score: Math.min(1, 0.3 + nameHits * 0.3), parentId: id, discoverySource: 'local', reason: depth + 1 <= opts.maxDepth ? 'subfolder' : 'beyond max depth' });
        graph.link(id, cid, 'contains');
        if (depth + 1 <= opts.maxDepth) queue.push({ dir: full, depth: depth + 1, id: cid });
        continue;
      }
      if (!ent.isFile() && !isBundle) continue;
      let st: import('node:fs').Stats;
      try {
        st = await fs.stat(full);
      } catch {
        continue;
      }
      const category = categorize(full);
      const nameTokens = tokenize(ent.name.replace(/\.[^.]+$/, ''));
      const nameHits = nameTokens.filter((t) => kw.has(t)).length;
      const fid = graph.nodeIdFor('file', full);
      const relevance = Math.min(1, 0.2 + nameHits * 0.25 + (category === 'project' || category === 'video' ? 0.1 : 0));
      graph.ensure({
        id: fid, kind: 'file', label: ent.name, location: full, status: 'explored', depth: depth + 1, score: relevance, parentId: id,
        discoverySource: 'local', reason: nameHits ? `name matches task` : category,
        meta: { size: st.size, mtime: st.mtimeMs, category, ext: path.extname(ent.name).toLowerCase() },
      });
      graph.link(id, fid, 'contains');
      files.push({ path: full, name: ent.name, size: st.size, mtime: st.mtimeMs, category, nodeId: fid, relevance });
      opts.onProgress?.(files.length);
    }
    graph.patch(id, { status: 'explored' });
  }

  // Second pass: inspect contents of the most promising documents (bounded).
  if (opts.parseContents) {
    const docs = files.filter((f) => f.category === 'document' || f.category === 'code').sort((a, b) => b.relevance - a.relevance || b.mtime - a.mtime).slice(0, 25);
    for (const f of docs) {
      if (opts.signal?.aborted) break;
      try {
        const parsed = await parseFile(f.path);
        const passages = rankPassages(parsed.text, opts.keywords, 3);
        for (const p of passages) graph.addEvidence(f.nodeId, 'passage', p.text, f.path, p.score);
        graph.patch(f.nodeId, { meta: { chars: parsed.text.length, headings: parsed.headings.slice(0, 10), parseNote: parsed.note } });
        // Relationships between documents: references to other local files by name, and to URLs.
        for (const link of parsed.links.slice(0, 20)) {
          const lid = graph.nodeIdFor('webpage', link.href);
          graph.ensure({ id: lid, kind: 'webpage', label: link.href, location: link.href, status: 'discovered', depth: 2, score: 0.4, parentId: f.nodeId, discoverySource: 'document', reason: 'referenced in local document' });
          graph.link(f.nodeId, lid, 'references');
        }
      } catch (e) {
        graph.patch(f.nodeId, { error: `parse failed: ${(e as Error).message}` });
      }
    }
    for (const f of files.filter((x) => x.category === 'video' || x.category === 'audio').slice(0, 15)) {
      const md = await spotlightMetadata(f.path);
      if (Object.keys(md).length) graph.patch(f.nodeId, { meta: { spotlight: md } });
    }
  }
  return files;
}
