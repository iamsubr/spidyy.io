// Controlled internal tool registry. The model can only request these operations; inputs are
// validated with zod before execution. No arbitrary shell or code execution is exposed.
import { z } from 'zod';
import type { ToolSpec } from '../intelligence/providers/provider';

export interface ToolOutput {
  text: string;
  images?: { mediaType: 'image/jpeg' | 'image/png'; data: string }[];
  isError?: boolean;
  /** Set by `finish` to end the loop. */
  done?: boolean;
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  category: 'crawl' | 'browser' | 'filesystem' | 'desktop' | 'control';
  run: (input: z.infer<S>) => Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodType>(t: ToolDef<S>): ToolDef<S> {
  return t;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();
  register(t: ToolDef): void {
    this.tools.set(t.name, t);
  }
  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => {
      const schema = z.toJSONSchema(t.schema, { target: 'draft-7' }) as Record<string, unknown>;
      delete schema.$schema;
      return { name: t.name, description: t.description, inputSchema: schema };
    });
  }
  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }
  async execute(name: string, input: unknown): Promise<ToolOutput> {
    const t = this.tools.get(name);
    if (!t) return { text: `Unknown tool "${name}".`, isError: true };
    const parsed = t.schema.safeParse(input);
    if (!parsed.success) return { text: `Invalid input for ${name}: ${parsed.error.message}`, isError: true };
    try {
      return await t.run(parsed.data);
    } catch (e) {
      return { text: `${name} failed: ${(e as Error).message}`, isError: true };
    }
  }
}
