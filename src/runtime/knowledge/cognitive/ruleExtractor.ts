// Deterministic extractor (no AI). Reads schema.org JSON-LD and commerce meta tags for products,
// prices and discounts, and classifies customer pain points in reviews/comments with a curated
// lexicon tuned for Indian D2C categories. Used offline, in tests, and as the baseline the
// evaluation pipeline compares model-based extractors against.
import * as cheerio from 'cheerio';
import type { CapturedItem, ExtractionInput, Extractor, Signal } from './types';

export const PAIN_POINTS: { label: string; pattern: RegExp }[] = [
  { label: 'skin irritation', pattern: /\b(irritat\w*|burn(ed|ing|s|t)?|itch\w*|redness|stinging|rash(es)?|allerg\w*)\b/i },
  { label: 'breakouts', pattern: /\b(break ?outs?|broke me out|pimples?|acne flare|purging)\b/i },
  { label: 'greasy or sticky texture', pattern: /\b(greasy|sticky|oily residue|heavy texture)\b/i },
  { label: 'unpleasant smell', pattern: /\b(smells? (bad|awful|weird|strong)|bad (smell|odou?r)|stinks?)\b/i },
  { label: 'not effective', pattern: /\b(no (results?|difference|effect)|didn'?t work|does(n'?t| not) work|waste of money|useless)\b/i },
  { label: 'packaging leak or damage', pattern: /\b(leak\w*|spill\w*|broken (seal|bottle|pump)|damaged (packag\w*|box|product)|cap (broke|missing))\b/i },
  { label: 'late or failed delivery', pattern: /\b(late delivery|delayed|not (yet )?delivered|never (arrived|received)|delivery (issue|problem))\b/i },
  { label: 'wrong or missing item', pattern: /\b(wrong (item|product|shade|size)|missing (item|product)|received (a )?different)\b/i },
  { label: 'refund or return problems', pattern: /\b(refund|return (request|policy|issue)|no replacement|replacement (denied|issue))\b/i },
  { label: 'poor customer service', pattern: /\b(customer (care|service|support)|no response|rude|unhelpful)\b/i },
  { label: 'fake or expired product', pattern: /\b(fake|counterfeit|duplicate product|expired|near expiry|old stock)\b/i },
  { label: 'overpriced', pattern: /\b(overpriced|too (expensive|costly)|not worth (the )?(price|money))\b/i },
  { label: 'size or fit issues', pattern: /\b(size (issue|problem)|too (small|big|tight|loose)|doesn'?t fit|wrong fit)\b/i },
  { label: 'quality decline', pattern: /\b(quality (has )?(dropped|declined|gone down)|poor quality|cheap quality|fell apart|faded)\b/i },
];
const NEGATIVE = /\b(bad|worst|terrible|awful|disappoint\w*|horrible|poor|never again|regret|1 star|one star)\b/i;

export function classifyPainPoints(text: string): string[] {
  return PAIN_POINTS.filter((p) => p.pattern.test(text)).map((p) => p.label);
}

const toNum = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const n = Number(v.replace(/[,₹\s]|rs\.?|inr/gi, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

function jsonLdProducts($: cheerio.CheerioAPI): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).contents().text());
      const visit = (n: unknown) => {
        if (Array.isArray(n)) return n.forEach(visit);
        if (!n || typeof n !== 'object') return;
        const o = n as Record<string, unknown>;
        const t = o['@type'];
        if (t === 'Product' || (Array.isArray(t) && t.includes('Product'))) out.push(o);
        if (o['@graph']) visit(o['@graph']);
      };
      visit(data);
    } catch {
      /* ignore malformed JSON-LD */
    }
  });
  return out;
}

export class RuleExtractor implements Extractor {
  readonly name = 'rule';
  readonly version = '1';
  readonly model = null;
  readonly promptVersion = null;

  async extract(input: ExtractionInput): Promise<{ signals: Signal[] }> {
    const signals: Signal[] = [];
    const brandHint = input.hints.brand;
    let productName = input.hints.product;
    let brandName = brandHint;
    if (input.html) {
      const $ = cheerio.load(input.html);
      for (const p of jsonLdProducts($)) {
        const name = String(p.name || productName || '').trim();
        if (!name) continue;
        const brand = typeof p.brand === 'string' ? p.brand : (p.brand as Record<string, unknown>)?.name ? String((p.brand as Record<string, unknown>).name) : brandHint;
        productName = name;
        brandName = brand || brandName;
        const offers = (Array.isArray(p.offers) ? p.offers[0] : p.offers) as Record<string, unknown> | undefined;
        const entity = { type: 'product' as const, name, brand: brand || undefined, category: typeof p.category === 'string' ? p.category : input.hints.category };
        signals.push({ entity, eventType: 'product_listing', attribute: 'listing', value: name, quote: name, confidence: 0.95 });
        const price = toNum(offers?.price ?? offers?.lowPrice);
        if (price !== null) signals.push({ entity, eventType: 'price', attribute: 'price', value: price, unit: String(offers?.priceCurrency || 'INR'), quote: `${offers?.priceCurrency || '₹'} ${price}`, confidence: 0.95 });
        const avail = offers?.availability ? String(offers.availability).split('/').pop() : null;
        if (avail) signals.push({ entity, eventType: 'other', attribute: 'availability', value: avail, confidence: 0.9 });
        const rating = (p.aggregateRating as Record<string, unknown>) || null;
        if (rating && toNum(rating.ratingValue) !== null) signals.push({ entity, eventType: 'review', attribute: 'rating', value: toNum(rating.ratingValue)!, quote: `${rating.ratingValue} (${rating.reviewCount ?? rating.ratingCount ?? '?'} ratings)`, confidence: 0.9 });
      }
      if (!signals.some((s) => s.attribute === 'price')) {
        const metaPrice = toNum($('meta[property="product:price:amount"]').attr('content') ?? $('meta[property="og:price:amount"]').attr('content'));
        const name = productName || $('meta[property="og:title"]').attr('content') || input.title || '';
        if (metaPrice !== null && name) signals.push({ entity: { type: 'product', name, brand: brandName, category: input.hints.category }, eventType: 'price', attribute: 'price', value: metaPrice, unit: $('meta[property="product:price:currency"]').attr('content') || 'INR', quote: `price ${metaPrice}`, confidence: 0.85 });
      }
    }
    // Plain-text fallback: an explicit ₹ price with a known product name (low confidence).
    if (!signals.some((s) => s.attribute === 'price') && productName) {
      const m = /₹\s?([\d,]+(?:\.\d+)?)/.exec(input.text);
      const price = m ? toNum(m[1]) : null;
      if (price !== null) signals.push({ entity: { type: 'product', name: productName, brand: brandName, category: input.hints.category }, eventType: 'price', attribute: 'price', value: price, unit: 'INR', quote: m![0], confidence: 0.55 });
    }
    const off = /(\d{1,2})\s?% off/i.exec(input.text);
    if (off && productName) signals.push({ entity: { type: 'product', name: productName, brand: brandName, category: input.hints.category }, eventType: 'discount', attribute: 'discount_pct', value: Number(off[1]), unit: '%', quote: off[0], confidence: 0.7 });
    for (const item of input.items) signals.push(...this.fromItem(item, { productName, brandName, category: input.hints.category }));
    return { signals };
  }

  private fromItem(item: CapturedItem, ctx: { productName?: string; brandName?: string; category?: string }): Signal[] {
    const product = item.product || ctx.productName;
    const brand = item.brand || ctx.brandName;
    const entity = product ? { type: 'product' as const, name: product, brand, category: ctx.category } : brand ? { type: 'brand' as const, name: brand, category: ctx.category } : ctx.category ? { type: 'category' as const, name: ctx.category } : null;
    if (!entity) return [];
    const out: Signal[] = [];
    if (item.kind === 'ad') out.push({ entity, eventType: 'ad_creative', attribute: 'ad_copy', value: item.text.slice(0, 500), quote: item.text.slice(0, 300), observedAt: item.date, confidence: 0.9 });
    if (item.kind === 'listing' && item.price) out.push({ entity, eventType: 'price', attribute: 'price', value: item.price, unit: 'INR', quote: item.text.slice(0, 200), observedAt: item.date, confidence: 0.8 });
    if (item.kind === 'review' || item.kind === 'comment' || item.kind === 'post') {
      const pains = classifyPainPoints(item.text);
      const negative = pains.length > 0 || (item.rating !== undefined && item.rating <= 2) || NEGATIVE.test(item.text);
      for (const label of pains) out.push({ entity, eventType: 'complaint', attribute: 'pain_point', value: label, quote: item.text.slice(0, 400), observedAt: item.date, confidence: 0.75 });
      if (!pains.length) out.push({ entity, eventType: item.kind === 'review' ? 'review' : 'mention', attribute: negative ? 'negative_mention' : 'mention', value: item.text.slice(0, 300), quote: item.text.slice(0, 300), observedAt: item.date, confidence: 0.6 });
    }
    return out;
  }
}
