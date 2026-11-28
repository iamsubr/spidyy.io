// Deterministic relevance scoring and URL hygiene. The AI layer can boost or demote candidates,
// but routine prioritisation is done here so the crawler keeps working between model turns.

const STOPWORDS = new Set(
  `a an and are as at be by for from has have how i in is it its my of on or our that the their them this to was were
  what when where which who why will with you your me find make create please can could would should about into over
  then than also all any some more most best top using use via do does did get give new latest compare comparison
  research list them they those these there here it's i'm we us it leading structured plan resources
  learning-plan organise organize upload optimise optimize analyse analyze crawl crawling explore exploring
  browse visit scrape check look often frequently tell show`.split(/\s+/),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]/g) || []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t),
  );
}

export function keywordsFrom(text: string, max = 14): string[] {
  const counts = new Map<string, number>();
  for (const t of tokenize(text)) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([k]) => k);
}

const ASSET_EXT = /\.(png|jpe?g|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|mp3|wav|zip|gz|dmg|exe|pkg|apk|iso)(\?|$)/i;
const DOC_EXT = /\.(pdf|docx?|pptx?|xlsx?|csv|txt|md|rtf|odt)(\?|$)/i;
const LOW_VALUE = /(\/|^)(login|signin|sign-in|signup|sign-up|register|logout|account|cart|checkout|privacy|terms|cookie|legal|careers?|jobs|press|status|sitemap|cdn-cgi|wp-admin|feed|rss|share|intent\/tweet)(\/|$|\?|#|\.)/i;
const SOCIAL = /(^|\.)(facebook|twitter|x|instagram|linkedin|tiktok|pinterest)\.com$/i;

export function canonicalUrl(raw: string, base?: string): string | null {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    // strip tracking params
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|msclkid|msockid|mc_|ref$|ref_src|igshid|si$)/i.test(k)) u.searchParams.delete(k);
    }
    u.searchParams.sort();
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString();
  } catch {
    return null;
  }
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function domainAllowed(url: string, allowed: string[]): boolean {
  if (!allowed.length) return true;
  const host = domainOf(url);
  return allowed.some((d) => {
    const dd = d.toLowerCase().replace(/^\*\./, '').replace(/^www\./, '');
    return host === dd || host.endsWith('.' + dd);
  });
}

export type UrlClass = 'page' | 'document' | 'asset' | 'low_value' | 'social';

export function classifyUrl(url: string): UrlClass {
  if (ASSET_EXT.test(url)) return 'asset';
  if (DOC_EXT.test(url)) return 'document';
  if (SOCIAL.test(domainOf(url))) return 'social';
  try {
    if (LOW_VALUE.test(new URL(url).pathname)) return 'low_value';
  } catch {
    /* ignore */
  }
  return 'page';
}

export interface ScoreInput {
  url: string;
  anchorText: string;
  parentScore: number;
  depth: number;
  domainCount: number;
  sameDomainAsParent: boolean;
}

export interface ScoreResult {
  score: number;
  reason: string;
  matched: string[];
}

/** Score a discovered link for the crawl frontier: relevance × information value × novelty − cost. */
export function scoreCandidate(keywords: string[], input: ScoreInput): ScoreResult {
  const text = `${input.anchorText} ${decodeURIComponentSafe(input.url).replace(/[\/_?=&.-]+/g, ' ')}`.toLowerCase();
  const tokens = new Set(tokenize(text));
  const matched = keywords.filter((k) => tokens.has(k) || text.includes(k));
  const relevance = keywords.length ? Math.min(1, matched.length / Math.max(2, Math.min(keywords.length, 5))) : 0.3;
  const cls = classifyUrl(input.url);
  const valueBonus = cls === 'document' ? 0.12 : 0;
  const noveltyPenalty = Math.min(0.3, input.domainCount * 0.03);
  const depthPenalty = input.depth * 0.08;
  const crossSiteBonus = input.sameDomainAsParent ? 0 : 0.05;
  const score = Math.max(
    0,
    Math.min(1, 0.6 * relevance + 0.25 * input.parentScore + valueBonus + crossSiteBonus - noveltyPenalty - depthPenalty + 0.1),
  );
  const parts: string[] = [];
  if (matched.length) parts.push(`matches ${matched.slice(0, 4).join(', ')}`);
  else parts.push('no keyword match');
  if (cls === 'document') parts.push('document');
  if (input.parentScore > 0.5) parts.push('relevant parent');
  if (noveltyPenalty > 0.1) parts.push(`domain already explored ×${input.domainCount}`);
  return { score: Number(score.toFixed(3)), reason: parts.join('; '), matched };
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Split text into passages and score them against the task keywords. */
export function rankPassages(text: string, keywords: string[], max = 5): { text: string; score: number }[] {
  const paras = text
    .split(/\n{1,}|(?<=[.!?])\s{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 60 && p.length <= 1500);
  if (!keywords.length) return paras.slice(0, max).map((p) => ({ text: p, score: 0.2 }));
  const scored = paras.map((p) => {
    const toks = tokenize(p);
    const set = new Set(toks);
    const hits = keywords.filter((k) => set.has(k)).length;
    const hasNumbers = /[$€£]\s?\d|\d+(\.\d+)?\s?(%|usd|per|\/mo|month|year|credits?)/i.test(p) ? 0.15 : 0;
    return { text: p, score: Number((hits / Math.min(keywords.length, 6) + hasNumbers).toFixed(3)) };
  });
  return scored
    .filter((s) => s.score > 0.2)
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}

/** Heuristic prompt-injection detector for crawled content. Content is always treated as data;
 *  this only flags pages so the user and model know they contain agent-directed instructions. */
export function looksLikeInjection(text: string): boolean {
  return /(ignore (all |any )?(previous|prior|above) instructions|you are (now )?an? (ai|assistant|agent)|system prompt|disregard (your|the) (rules|instructions)|as an ai (agent|assistant),? you must|<\s*\/?\s*(system|assistant)\s*>)/i.test(
    text,
  );
}
