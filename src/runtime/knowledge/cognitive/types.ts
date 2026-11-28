// Shared contracts for the Cognitive Core. Extractors turn one raw artifact into structured
// signals; the pipeline resolves entities and records them as observations.
import { z } from 'zod';

export const signalSchema = z.object({
  entity: z.object({
    type: z.enum(['brand', 'product', 'category', 'topic']),
    name: z.string().min(1).max(200),
    brand: z.string().max(200).optional().describe('Brand name when entity.type is product'),
    category: z.string().max(120).optional(),
  }),
  eventType: z.enum(['price', 'discount', 'product_listing', 'ad_creative', 'complaint', 'review', 'mention', 'launch', 'other']),
  attribute: z.string().min(1).max(60).describe('e.g. price, discount_pct, rating, pain_point, ad_copy, launch'),
  value: z.union([z.string().max(2000), z.number(), z.boolean()]),
  unit: z.string().max(20).optional(),
  quote: z.string().max(1000).optional().describe('Verbatim supporting text from the source'),
  observedAt: z.string().optional().describe('ISO date the fact applies to, if the source states it'),
  confidence: z.number().min(0).max(1),
});
export type Signal = z.infer<typeof signalSchema>;
export const extractionSchema = z.object({ signals: z.array(signalSchema).max(200) });

/** The full captured content of one artifact (decoded from the stored envelope). */
export interface ExtractionInput {
  url: string;
  title: string | null;
  html: string | null;
  text: string;
  capturedAt: string;
  publishedAt: string | null;
  hints: { brand?: string; product?: string; category?: string };
  /** Structured items the crawler already separated (reviews, comments, ads, listings). */
  items: CapturedItem[];
}
export interface CapturedItem {
  kind: 'review' | 'comment' | 'ad' | 'listing' | 'post';
  text: string;
  author?: string;
  rating?: number;
  date?: string;
  url?: string;
  price?: number;
  product?: string;
  brand?: string;
}

export interface Usage {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  latencyMs: number;
}

export interface Extractor {
  readonly name: string; // family, e.g. rule | llm
  readonly version: string; // bump to reprocess artifacts with new logic
  readonly model: string | null;
  readonly promptVersion: string | null;
  extract(input: ExtractionInput): Promise<{ signals: Signal[]; usage?: Usage }>;
}
