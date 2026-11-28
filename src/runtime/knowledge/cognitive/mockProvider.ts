// Deterministic ModelProvider for tests and offline development. It never calls a network.
// `respond` maps the request to the submit-tool input it should return.
import type { ChatRequest, ChatResponse, ModelProvider } from '../../intelligence/providers/provider';

export class MockModelProvider implements ModelProvider {
  readonly id = 'anthropic' as const; // satisfies the union; never used for network calls
  readonly supportsVision = false;
  calls: ChatRequest[] = [];
  constructor(readonly model: string, private respond: (req: ChatRequest) => unknown) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    const input = this.respond(req);
    const text = JSON.stringify(req.messages).length;
    return {
      message: { role: 'assistant', parts: [{ type: 'tool_call', id: `mock_${this.calls.length}`, name: 'submit', input: input as Record<string, unknown> }] },
      stopReason: 'tool_use',
      usage: { inputTokens: Math.ceil(text / 4), outputTokens: Math.ceil(JSON.stringify(input).length / 4) },
      model: this.model,
    };
  }
}
