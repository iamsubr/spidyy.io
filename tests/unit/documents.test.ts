import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseFile, parseHtml } from '../../src/runtime/crawler/adapters/document';
import { tmpDir } from '../helpers';

/** Builds a minimal valid single-page PDF containing `text`. */
export function minimalPdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

describe('document parsing', () => {
  it('parses HTML: title, description, headings, links, main text without scripts/nav', () => {
    const html = `<html><head><title>Pricing</title><meta name="description" content="Plans"></head><body><nav><a href="/home">Home</a></nav>
      <main><h1>Plans</h1><p>Pro costs $28 per month.</p><script>evil()</script><a href="/docs/api">API docs</a><a href="mailto:x@y.z">mail</a></main></body></html>`;
    const d = parseHtml(html, 'https://ex.com/pricing');
    expect(d.title).toBe('Pricing');
    expect(d.description).toBe('Plans');
    expect(d.headings).toContain('Plans');
    expect(d.text).toContain('Pro costs $28 per month.');
    expect(d.text).not.toContain('evil');
    expect(d.links.map((l) => l.href)).toEqual(expect.arrayContaining(['https://ex.com/home', 'https://ex.com/docs/api']));
    expect(d.links.some((l) => l.href.startsWith('mailto'))).toBe(false);
  });

  it('parses text/markdown files and finds referenced URLs', async () => {
    const dir = tmpDir();
    const p = path.join(dir, 'notes.md');
    fs.writeFileSync(p, '# Sources\nSee https://example.org/paper for details.');
    const d = await parseFile(p);
    expect(d.headings).toEqual(['Sources']);
    expect(d.links[0].href).toBe('https://example.org/paper');
  });

  it('extracts PDF text', async () => {
    const dir = tmpDir();
    const p = path.join(dir, 'report.pdf');
    fs.writeFileSync(p, minimalPdf('Revenue grew 42 percent in 2025'));
    const d = await parseFile(p);
    expect(d.format).toBe('pdf');
    expect(d.text).toContain('Revenue grew 42 percent');
  });

  it.skipIf(process.platform !== 'darwin')('extracts DOCX text via textutil', async () => {
    const dir = tmpDir();
    const txt = path.join(dir, 'src.txt');
    fs.writeFileSync(txt, 'Key figure: 1.2 million users');
    execFileSync('textutil', ['-convert', 'docx', txt, '-output', path.join(dir, 'doc.docx')]);
    const d = await parseFile(path.join(dir, 'doc.docx'));
    expect(d.text).toContain('1.2 million users');
  });
});
