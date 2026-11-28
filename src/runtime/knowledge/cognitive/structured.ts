// Provider-independent structured output: asks any ModelProvider to call a single "submit" tool
// whose input is validated against a zod schema, with retries on invalid output, and reports
// token usage / estimated cost / latency for tracking.
import { z } from 'zod';
import type { ModelProvider } from '../../intelligence/providers/provider';
import { withRetries } from '../../intelligence/providers/provider';
import type { Usage } from './types';

// USD per 1M tokens (input, output). Estimates for reporting only; unknown models count as 0.
const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
  'gemini-3.5-flash': [0.3, 2.5], 'gemini-3.5-flash-lite': [0.1, 0.4],
};
export const estimateCost = (model: string, tin: number, tout: number) => {
  const p = PRICES[model] || Object.entries(PRICES).find(([k]) => model.startsWith(k))?.[1];
  return p ? (tin * p[0] + tout * p[1]) / 1e6 : 0;
};

export async function callStructured<S extends z.ZodType>(provider: ModelProvider, opts: { system: string; user: string; schema: S; description: string; attempts?: number }): Promise<{ data: z.infer<S>; usage: Usage }> {
  const inputSchema = z.toJSONSchema(opts.schema, { target: 'draft-7' }) as Record<string, unknown>;
  delete inputSchema.$schema;
  const usage: Usage = { tokensIn: 0, tokensOut: 0, costUsd: 0, latencyMs: 0 };
  let feedback = '';
  const max = opts.attempts ?? 3;
  for (let attempt = 1; attempt <= max; attempt++) {
    const t0 = Date.now();
    const res = await withRetries(() => provider.chat({
      system: opts.system,
      messages: [{ role: 'user', parts: [{ type: 'text', text: opts.user + (feedback ? `\n\nYour previous answer was invalid: ${feedback}\nCall submit again with valid input.` : '\n\nRespond only by calling the submit tool.') }] }],
      tools: [{ name: 'submit', description: opts.description, inputSchema }],
      maxTokens: 8000,
    }));
    usage.latencyMs += Date.now() - t0;
    usage.tokensIn += res.usage.inputTokens;
    usage.tokensOut += res.usage.outputTokens;
    usage.costUsd = estimateCost(provider.model, usage.tokensIn, usage.tokensOut);
    const call = res.message.parts.find((p) => p.type === 'tool_call' && p.name === 'submit') as { input: unknown } | undefined;
    if (!call) {
      feedback = 'no submit tool call';
      continue;
    }
    const parsed = opts.schema.safeParse(call.input);
    if (parsed.success) return { data: parsed.data, usage };
    feedback = parsed.error.message.slice(0, 600);
  }
  throw new Error(`model did not return valid structured output after ${max} attempts: ${feedback}`);
}
