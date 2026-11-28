// Model-provider abstraction. The orchestrator speaks this neutral format; adapters translate
// to Anthropic / OpenAI wire formats. Credentials never appear in prompts or page content.

export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: 'image/jpeg' | 'image/png'; data: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; content: string; images?: { mediaType: 'image/jpeg' | 'image/png'; data: string }[]; isError?: boolean };

export interface Message {
  role: 'user' | 'assistant';
  parts: Part[];
  /** Provider-native assistant content, replayed unchanged (keeps thinking blocks valid). */
  raw?: { provider: string; content: unknown };
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ChatResponse {
  message: Message;
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';
  usage: { inputTokens: number; outputTokens: number };
  model: string;
}

export interface ModelProvider {
  readonly id: 'anthropic' | 'openai' | 'gemini';
  readonly model: string;
  readonly supportsVision: boolean;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
    super(message);
  }
}

/**
 * Retries transient provider failures. Rate limits (e.g. free-tier per-minute quotas) honour the
 * provider's requested delay and get more patience than other errors.
 */
export async function withRetries<T>(fn: () => Promise<T>, attempts = 3, onWait?: (ms: number, reason: string) => void): Promise<T> {
  let last: unknown;
  const max = attempts + 3; // extra attempts reserved for rate limits
  for (let i = 0, plain = 0; i < max; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (e instanceof ProviderError && !e.retryable) throw e;
      const rateLimited = e instanceof ProviderError && e.retryAfterMs !== undefined;
      if (!rateLimited && ++plain >= attempts) break;
      const wait = rateLimited ? Math.min(65000, Math.max(5000, e.retryAfterMs!)) : 1000 * 2 ** i;
      onWait?.(wait, (e as Error).message);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw last;
}
