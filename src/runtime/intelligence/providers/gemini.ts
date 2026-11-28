// Google Gemini adapter (official @google/genai SDK, function calling). Model content is replayed
// unchanged (it may carry thought signatures that must be sent back as-is).
import { ApiError, GoogleGenAI, type Content, type Part as GPart } from '@google/genai';
import type { ChatRequest, ChatResponse, Message, ModelProvider, Part } from './provider';
import { ProviderError } from './provider';

export class GeminiProvider implements ModelProvider {
  readonly id = 'gemini' as const;
  readonly supportsVision = true;
  private client: GoogleGenAI;

  constructor(apiKey: string, readonly model: string) {
    this.client = new GoogleGenAI({ apiKey });
  }

  /** Models this key can call that support generateContent (names without the 'models/' prefix). */
  async listModels(): Promise<string[]> {
    const out: string[] = [];
    const pager = await this.client.models.list({ config: { pageSize: 100 } });
    for await (const m of pager) {
      const actions = (m as { supportedActions?: string[] }).supportedActions || [];
      if (m.name && (!actions.length || actions.includes('generateContent'))) out.push(m.name.replace(/^models\//, ''));
    }
    return out;
  }

  private toWire(messages: Message[]): Content[] {
    // Gemini function responses are matched by name, so remember which tool each call id used.
    const nameOf = new Map<string, string>();
    for (const m of messages) for (const p of m.parts) if (p.type === 'tool_call') nameOf.set(p.id, p.name);
    return messages.map((m) => {
      if (m.role === 'assistant' && m.raw?.provider === 'gemini') return m.raw.content as Content;
      const parts: GPart[] = [];
      for (const p of m.parts) {
        if (p.type === 'text') parts.push({ text: p.text });
        else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mediaType, data: p.data } });
        else if (p.type === 'tool_call') parts.push({ functionCall: { id: p.id, name: p.name, args: p.input } });
        else if (p.type === 'tool_result') {
          parts.push({ functionResponse: { id: p.id, name: nameOf.get(p.id) || 'tool', response: p.isError ? { error: p.content } : { output: p.content } } });
          for (const img of p.images || []) parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
        }
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts };
    });
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    let res;
    try {
      res = await this.client.models.generateContent({
        model: this.model,
        contents: this.toWire(req.messages),
        config: {
          systemInstruction: req.system,
          maxOutputTokens: req.maxTokens ?? 16000,
          abortSignal: req.signal,
          ...(req.tools.length ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }] } : {}),
        },
      });
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 400 && /api key/i.test(e.message)) throw new ProviderError('Gemini API key was rejected. Update it in Settings → AI model.', false);
        if (e.status === 401 || e.status === 403) throw new ProviderError(`Gemini refused the key or project: ${e.message.slice(0, 300)}`, false);
        if (e.status === 404) throw new ProviderError(`Gemini model “${this.model}” not found — change the model name in Settings.`, false);
        if (e.status === 429) {
          const secs = Number(/retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/.exec(e.message)?.[1] || 30);
          const daily = /PerDay|per day|daily/i.test(e.message);
          throw new ProviderError(daily ? 'Gemini free-tier daily quota used up — try again tomorrow or use a paid key.' : 'Gemini rate limit / free-tier quota reached.', !daily, daily ? undefined : Math.ceil(secs * 1000) + 1000);
        }
        if (e.status >= 500) throw new ProviderError(`Gemini server error: ${e.message.slice(0, 200)}`, true);
        throw new ProviderError(`Gemini rejected the request: ${e.message.slice(0, 400)}`, false);
      }
      throw new ProviderError(`Network error talking to Gemini: ${(e as Error).message}`, true);
    }

    const cand = res.candidates?.[0];
    const content: Content = cand?.content ?? { role: 'model', parts: [] };
    const parts: Part[] = [];
    let n = 0;
    for (const p of content.parts || []) {
      if (p.text && !p.thought) parts.push({ type: 'text', text: p.text });
      if (p.functionCall) {
        // Ensure every call has an id we can match results to; write it back into the replayed content.
        p.functionCall.id ||= `gc_${Date.now().toString(36)}_${n++}`;
        parts.push({ type: 'tool_call', id: p.functionCall.id, name: p.functionCall.name || '', input: (p.functionCall.args || {}) as Record<string, unknown> });
      }
    }
    const fr = String(cand?.finishReason || '');
    const blocked = !!res.promptFeedback?.blockReason || /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(fr);
    return {
      message: { role: 'assistant', parts, raw: { provider: 'gemini', content: { role: 'model', parts: content.parts || [] } } },
      stopReason: blocked ? 'refusal' : parts.some((p) => p.type === 'tool_call') ? 'tool_use' : fr === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn',
      usage: { inputTokens: res.usageMetadata?.promptTokenCount || 0, outputTokens: (res.usageMetadata?.candidatesTokenCount || 0) + (res.usageMetadata?.thoughtsTokenCount || 0) },
      model: res.modelVersion || this.model,
    };
  }
}
