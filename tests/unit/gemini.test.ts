// Gemini adapter wire-format test with a fake client (no network, no key).
import { describe, expect, it } from 'vitest';
import { GeminiProvider } from '../../src/runtime/intelligence/providers/gemini';
import type { Message } from '../../src/runtime/intelligence/providers/provider';

describe('Gemini provider', () => {
  it('maps tools, tool calls and tool results; replays model content unchanged', async () => {
    const prov = new GeminiProvider('test-key', 'gemini-test');
    const calls: Record<string, unknown>[] = [];
    (prov as unknown as { client: unknown }).client = {
      models: {
        generateContent: async (req: Record<string, unknown>) => {
          calls.push(JSON.parse(JSON.stringify(req, (k, v) => (k === 'abortSignal' ? undefined : v))));
          return {
            candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Searching.' }, { functionCall: { name: 'web_search', args: { query: 'upgrad' } }, thoughtSignature: 'sig123' }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
            modelVersion: 'gemini-test-001',
          };
        },
      },
    };
    const tools = [{ name: 'web_search', description: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }];
    const msgs: Message[] = [{ role: 'user', parts: [{ type: 'text', text: 'go' }] }];
    const r1 = await prov.chat({ system: 'sys', messages: msgs, tools });
    expect(r1.stopReason).toBe('tool_use');
    const call = r1.message.parts.find((p) => p.type === 'tool_call') as { id: string; name: string; input: Record<string, unknown> };
    expect(call.name).toBe('web_search');
    expect(call.input).toEqual({ query: 'upgrad' });
    expect(call.id).toBeTruthy();
    const req1 = calls[0] as { config: { systemInstruction: string; tools: { functionDeclarations: { name: string; parametersJsonSchema: unknown }[] }[] } };
    expect(req1.config.systemInstruction).toBe('sys');
    expect(req1.config.tools[0].functionDeclarations[0].name).toBe('web_search');

    msgs.push(r1.message, { role: 'user', parts: [{ type: 'tool_result', id: call.id, content: 'results…' }] });
    await prov.chat({ system: 'sys', messages: msgs, tools });
    const contents = (calls[1] as { contents: { role: string; parts: Record<string, unknown>[] }[] }).contents;
    expect(contents[1].role).toBe('model');
    expect(contents[1].parts[1]).toMatchObject({ thoughtSignature: 'sig123', functionCall: { id: call.id, name: 'web_search' } });
    expect(contents[2].parts[0]).toEqual({ functionResponse: { id: call.id, name: 'web_search', response: { output: 'results…' } } });
  });
});
