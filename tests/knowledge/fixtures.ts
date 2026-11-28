// SAMPLE FIXTURES FOR TESTS ONLY — fictional brands and pages, never real market data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeService } from '../../src/runtime/knowledge/service';
import { loadKnowledgeConfig } from '../../src/runtime/knowledge/config';
import type { ModelProvider } from '../../src/runtime/intelligence/providers/provider';

export function tmp(prefix = 'spidyy-kb-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function makeService(provider: ModelProvider | null = null, env: Record<string, string> = {}) {
  const dir = tmp();
  const cfg = loadKnowledgeConfig({ SPIDYY_KNOWLEDGE_DIR: dir, ...env });
  const svc = new KnowledgeService(cfg, provider);
  return { svc, dir };
}

export function productPage(o: { name: string; brand: string; price: number; category?: string; rating?: number; extra?: string }) {
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product', name: o.name, brand: { '@type': 'Brand', name: o.brand }, category: o.category ?? 'Face Serum',
    offers: { '@type': 'Offer', price: String(o.price), priceCurrency: 'INR', availability: 'https://schema.org/InStock' },
    ...(o.rating ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: o.rating, reviewCount: 120 } } : {}),
  };
  return `<!doctype html><html><head><title>${o.name} | ${o.brand}</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head>
  <body><main><h1>${o.name}</h1><p>Our vitamin C serum for glowing skin. Now ₹${o.price}.</p>${o.extra ?? ''}</main></body></html>`;
}

export const SAMPLE_URL = 'https://glowlab.example/products/vitamin-c-serum';
