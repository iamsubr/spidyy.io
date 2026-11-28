// OpenAI adapter (official `openai` SDK, Chat Completions with function tools).
import OpenAI from 'openai';
import type { ChatRequest, ChatResponse, Message, ModelProvider, Part } from './provider';
import { ProviderError } from './provider';

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export class OpenAIProvider implements ModelProvider {
  readonly id = 'openai' as const;
  readonly supportsVision = true;
  private client: OpenAI;

  constructor(apiKey: string, readonly model: string, private effort: 'low' | 'medium' | 'high') {
    this.client = new OpenAI({ apiKey, maxRetries: 2, timeout: 10 * 60 * 1000 });
  }

  private toWire(system: string, messages: Message[]): Msg[] {
    const out: Msg[] = [{ role: 'system', content: system }];
    for (const m of messages) {
      if (m.role === 'assistant') {
        const text = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
        const calls = m.parts.filter((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call');
        out.push({
          role: 'assistant',
          content: text || null,
          ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
        });
        continue;
      }
      const userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
      const pendingImages: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
      for (const p of m.parts) {
        if (p.type === 'tool_result') {
          out.push({ role: 'tool', tool_call_id: p.id, content: (p.isError ? 'ERROR: ' : '') + (p.content || '(empty)') });
          for (const img of p.images || []) pendingImages.push({ type: 'image_url', image_url: { url: `data:${img.mediaType};base64,${img.data}` } });
        } else if (p.type === 'text') userContent.push({ type: 'text', text: p.text });
        else if (p.type === 'image') userContent.push({ type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } });
      }
      // Tool messages cannot carry images, so attach them as a following user message.
      if (pendingImages.length) userContent.unshift({ type: 'text', text: 'Images returned by the previous tool call(s):' }, ...pendingImages);
      if (userContent.length) out.push({ role: 'user', content: userContent });
    }
    return out;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    let res: OpenAI.Chat.Completions.ChatCompletion;
    try {
      res = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: this.toWire(req.system, req.messages),
          tools: req.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
          max_completion_tokens: req.maxTokens ?? 16000,
          reasoning_effort: this.effort,
        },
        { signal: req.signal },
      );
    } catch (e) {
      if (e instanceof OpenAI.AuthenticationError) throw new ProviderError('OpenAI API key was rejected. Update it in Settings → Models.', false);
      if (e instanceof OpenAI.NotFoundError) throw new ProviderError(`OpenAI model ${this.model} not found`, false);
      if (e instanceof OpenAI.BadRequestError) throw new ProviderError(`OpenAI rejected the request: ${e.message}`, false);
      if (e instanceof OpenAI.RateLimitError) throw new ProviderError('OpenAI rate limit reached', true, 20000);
      if (e instanceof OpenAI.APIConnectionError) throw new ProviderError(`Network error talking to OpenAI: ${e.message}`, true);
      if (e instanceof OpenAI.APIError) throw new ProviderError(`OpenAI API error: ${e.message}`, (e.status ?? 500) >= 500);
      throw e;
    }
    const choice = res.choices[0];
    const parts: Part[] = [];
    if (choice?.message?.content) parts.push({ type: 'text', text: choice.message.content });
    for (const c of choice?.message?.tool_calls || []) {
      if (c.type !== 'function') continue;
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(c.function.arguments || '{}');
      } catch {
        input = { __invalid_json: c.function.arguments };
      }
      parts.push({ type: 'tool_call', id: c.id, name: c.function.name, input });
    }
    const fr = choice?.finish_reason;
    return {
      message: { role: 'assistant', parts },
      stopReason: fr === 'tool_calls' ? 'tool_use' : fr === 'stop' ? 'end_turn' : fr === 'length' ? 'max_tokens' : fr === 'content_filter' ? 'refusal' : 'other',
      usage: { inputTokens: res.usage?.prompt_tokens || 0, outputTokens: res.usage?.completion_tokens || 0 },
      model: res.model,
    };
  }
}
