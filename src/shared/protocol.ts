// Wire protocol between the UI (renderer) and the local runtime over an authenticated WebSocket.
import { z } from 'zod';
import type {
  Activity,
  AppSettings,
  Capability,
  ConfirmationRequest,
  Evidence,
  GraphEdge,
  GraphNode,
  LiveFrame,
  Task,
} from './types';

const limitsSchema = z.object({
  maxDepth: z.number().int().min(0).max(8),
  maxResources: z.number().int().min(1).max(1000),
  maxMinutes: z.number().min(1).max(240),
  concurrency: z.number().int().min(0).max(8),
  maxDownloadMB: z.number().min(1).max(2000),
  retryLimit: z.number().int().min(0).max(5),
  perDomainLimit: z.number().int().min(1).max(500),
});

export const commandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello') }),
  z.object({
    type: z.literal('task.create'),
    prompt: z.string().min(3).max(4000),
    readDirs: z.array(z.string()).default([]),
    writeDirs: z.array(z.string()).default([]),
    allowedDomains: z.array(z.string()).default([]),
    allowDesktop: z.boolean().default(false),
    mode: z.enum(['auto', 'general', 'social']).default('auto'),
    limits: limitsSchema.partial().optional(),
    siteSearch: z.object({ url: z.string().url(), query: z.string().min(1).max(300) }).optional(),
  }),
  z.object({ type: z.literal('task.list') }),
  z.object({ type: z.literal('task.get'), taskId: z.string() }),
  z.object({ type: z.literal('task.pause'), taskId: z.string() }),
  z.object({ type: z.literal('task.resume'), taskId: z.string() }),
  z.object({ type: z.literal('task.stop'), taskId: z.string() }),
  z.object({ type: z.literal('task.retry'), taskId: z.string() }),
  z.object({ type: z.literal('task.takeover'), taskId: z.string() }),
  z.object({ type: z.literal('task.release'), taskId: z.string(), note: z.string().max(2000).optional() }),
  z.object({ type: z.literal('task.message'), taskId: z.string(), text: z.string().min(1).max(4000) }),
  z.object({ type: z.literal('task.delete'), taskId: z.string() }),
  z.object({
    type: z.literal('task.grant'),
    taskId: z.string(),
    readDirs: z.array(z.string()).default([]),
    writeDirs: z.array(z.string()).default([]),
    allowDesktop: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('confirm.resolve'),
    confirmationId: z.string(),
    approved: z.boolean(),
    note: z.string().max(2000).optional(),
  }),
  z.object({
    type: z.literal('browser.userClick'),
    taskId: z.string(),
    x: z.number(),
    y: z.number(),
  }),
  z.object({ type: z.literal('settings.get') }),
  z.object({
    type: z.literal('settings.update'),
    settings: z
      .object({
        provider: z
          .object({
            active: z.enum(['anthropic', 'openai', 'gemini', 'none']),
            anthropicModel: z.string().min(1),
            openaiModel: z.string().min(1),
            geminiModel: z.string().min(1),
            effort: z.enum(['low', 'medium', 'high']),
          })
          .partial(),
        defaultLimits: limitsSchema.partial(),
        authorizedDirs: z.array(z.string()),
        requireConfirmation: z.boolean(),
        browserMode: z.enum(['spidyy', 'everyday']),
        knowledgeCapture: z.boolean(),
      })
      .partial(),
  }),
  z.object({ type: z.literal('provider.test') }),
  z.object({ type: z.literal('provider.models') }),
  z.object({ type: z.literal('browser.connect') }),
  // Market Knowledge Base access for the desktop app's local workspace (args validated per action).
  z.object({
    type: z.literal('knowledge'),
    action: z.enum(['overview', 'search', 'entities', 'history', 'observations', 'evidence', 'insights', 'insight', 'generateInsight', 'feedback', 'weekly', 'painPoints', 'apiInfo']),
    args: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({ type: z.literal('system.permissions') }),
  z.object({ type: z.literal('system.requestPermissions') }),
  z.object({ type: z.literal('capabilities.get') }),
]);

export type Command = z.infer<typeof commandSchema>;

export interface TaskSnapshot {
  task: Task;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: Evidence[];
  activity: Activity[];
  confirmations: ConfirmationRequest[];
  report: string | null;
}

export interface SystemPermissions {
  platform: string;
  helperAvailable: boolean;
  accessibility: boolean | null;
  screenRecording: boolean | null;
  notes: string[];
}

export type ServerEvent =
  | { type: 'hello'; version: string; providers: { anthropic: boolean; openai: boolean; gemini: boolean } }
  | { type: 'error'; message: string; requestId?: string }
  | { type: 'ack'; requestId?: string; data?: unknown }
  | { type: 'task.updated'; task: Task }
  | { type: 'task.deleted'; taskId: string }
  | { type: 'task.list'; tasks: Task[] }
  | { type: 'task.snapshot'; snapshot: TaskSnapshot }
  | { type: 'node.upsert'; node: GraphNode }
  | { type: 'edge.add'; edge: GraphEdge }
  | { type: 'evidence.add'; evidence: Evidence }
  | { type: 'activity'; activity: Activity }
  | { type: 'confirm.request'; request: ConfirmationRequest }
  | { type: 'confirm.resolved'; request: ConfirmationRequest }
  | { type: 'frame'; frame: LiveFrame }
  | { type: 'report'; taskId: string; markdown: string }
  | { type: 'settings'; settings: AppSettings; providers: { anthropic: boolean; openai: boolean; gemini: boolean } }
  | { type: 'permissions'; permissions: SystemPermissions }
  | { type: 'capabilities'; capabilities: Capability[] };

export interface ClientEnvelope {
  requestId?: string;
  command: Command;
}
