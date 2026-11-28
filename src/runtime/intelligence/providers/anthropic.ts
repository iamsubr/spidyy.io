// Anthropic Claude adapter (official @anthropic-ai/sdk). Defaults: claude-opus-5-5, adaptive
// thinking, configurable effort, server-side refusal fallbacks. Assistant content is replayed
// unchanged so thinking blocks stay valid across the agent loop.
import Anthropic from '@anthropic-ai/sdk';
import type { ChatRequest, ChatResponse, Message, ModelProvider, Part } from './provider';
import { ProviderError } from './provider';

export class AnthropicProvider implements ModelProvider {
  readonly id = 'anthropic' as const;
  readonly supportsVision = true;
  private client: Anthropic;
  private useFallbacks = true;

  constructor(apiKey: string, readonly model: string, private effort: 'low' | 'medium' | 'high') {
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: 10 * 60 * 1000 });
  }

  private toWire(messages: Message[]): Anthropic.Beta.BetaMessageParam[] {
    return messages.map((m) => {
      if (m.role === 'assistant' && m.raw?.provider === 'anthropic') {
        return { role: 'assistant', content: m.raw.content as Anthropic.Beta.BetaContentBlockParam[] };
      }
      const content: Anthropic.Beta.BetaContentBlockParam[] = m.parts.map((p: Part) => {
        switch (p.type) {
          case 'text':
            return { type: 'text', text: p.text };
          case 'image':
            return { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } };
          case 'tool_call':
            return { type: 'tool_use', id: p.id, name: p.name, input: p.input };
          case 'tool_result': {
            const inner: (Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam)[] = [{ type: 'text', text: p.content || '(empty)' }];
            for (const img of p.images || []) inner.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
            return { type: 'tool_result', tool_use_id: p.id, content: inner, is_error: p.isError || undefined };
          }
        }
      });
      return { role: m.role, content };
    });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const params = {
      model: this.model,
      max_tokens: req.maxTokens ?? 16000,
      system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
      messages: this.toWire(req.messages),
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema })),
      thinking: { type: 'adaptive' },
      output_config: { effort: this.effort },
      ...(this.useFallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    } as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming;

    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create(params, { signal: req.signal });
    } catch (e) {
      if (e instanceof Anthropic.BadRequestError && this.useFallbacks && /fallback/i.test(e.message)) {
        // Account or platform without server-side fallbacks: retry once without them.
        this.useFallbacks = false;
        return this.chat(req);
      }
      if (e instanceof Anthropic.AuthenticationError) throw new ProviderError('Anthropic API key was rejected. Update it in Settings → Models.', false);
      if (e instanceof Anthropic.PermissionDeniedError) throw new ProviderError(`Anthropic permission denied: ${e.message}`, false);
      if (e instanceof Anthropic.NotFoundError) throw new ProviderError(`Model ${this.model} not found: ${e.message}`, false);
      if (e instanceof Anthropic.BadRequestError) throw new ProviderError(`Anthropic rejected the request: ${e.message}`, false);
      if (e instanceof Anthropic.RateLimitError) throw new ProviderError('Anthropic rate limit reached', true, Number(e.headers?.get?.('retry-after') || 20) * 1000);
      if (e instanceof Anthropic.APIConnectionError) throw new ProviderError(`Network error talking to Anthropic: ${e.message}`, true);
      if (e instanceof Anthropic.APIError) throw new ProviderError(`Anthropic API error: ${e.message}`, (e.status ?? 500) >= 500);
      throw e;
    }

    const parts: Part[] = [];
    for (const b of res.content) {
      if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'tool_use') parts.push({ type: 'tool_call', id: b.id, name: b.name, input: (b.input || {}) as Record<string, unknown> });
    }
    const stop = res.stop_reason;
    return {
      message: { role: 'assistant', parts, raw: { provider: 'anthropic', content: res.content } },
      stopReason: stop === 'tool_use' ? 'tool_use' : stop === 'end_turn' ? 'end_turn' : stop === 'max_tokens' ? 'max_tokens' : stop === 'refusal' ? 'refusal' : 'other',
      usage: { inputTokens: res.usage.input_tokens + (res.usage.cache_read_input_tokens || 0), outputTokens: res.usage.output_tokens },
      model: res.model,
    };
  }
}
