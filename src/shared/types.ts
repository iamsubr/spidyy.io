// Shared domain types used by the runtime, the Electron main process and the renderer.
// Keep this file free of Node or DOM imports.

export type TaskStatus =
  | 'created'
  | 'analysing'
  | 'planning'
  | 'awaiting_permission'
  | 'ready'
  | 'running'
  | 'paused'
  | 'awaiting_confirmation'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const TERMINAL_STATUSES: TaskStatus[] = ['completed', 'failed', 'cancelled'];

export type ResourceStatus = 'discovered' | 'queued' | 'exploring' | 'explored' | 'skipped' | 'blocked' | 'failed';

export type NodeKind =
  | 'task'
  | 'website'
  | 'webpage'
  | 'search'
  | 'document'
  | 'download'
  | 'file'
  | 'folder'
  | 'application'
  | 'app_screen'
  | 'finding'
  | 'action';

export type EdgeKind =
  | 'discovered_from'
  | 'links_to'
  | 'references'
  | 'contains'
  | 'located_in'
  | 'related_to'
  | 'extracted_from'
  | 'used_in_task'
  | 'modified_by';

export type PermissionStatus = 'allowed' | 'denied' | 'needs_approval';

export interface CrawlLimits {
  maxDepth: number;
  maxResources: number;
  maxMinutes: number;
  concurrency: number;
  maxDownloadMB: number;
  retryLimit: number;
  perDomainLimit: number;
}

export const DEFAULT_LIMITS: CrawlLimits = {
  maxDepth: 3,
  maxResources: 60,
  maxMinutes: 15,
  concurrency: 0, // background helpers; the visible tab crawler always runs
  maxDownloadMB: 40,
  retryLimit: 1,
  perDomainLimit: 15,
};

export type TaskMode = 'general' | 'social';

export interface TaskScope {
  /** Local directories the user authorised for this task. */
  readDirs: string[];
  /** Subset of readDirs (or their children) where Spidyy may create files. */
  writeDirs: string[];
  /** If non-empty, the crawler and browser stay on these domains (and subdomains). */
  allowedDomains: string[];
  /** Whether desktop (non-browser) control is allowed for this task. */
  allowDesktop: boolean;
  limits: CrawlLimits;
  /** Operating mode: 'social' adds the Spidyy social media intelligence directive (v2.0). */
  mode?: TaskMode;
  /** Optional: type a query into a site's own search box in the tab before crawling. */
  siteSearch?: { url: string; query: string };
}

export interface PlanStep {
  id: string;
  title: string;
  status: 'pending' | 'active' | 'done' | 'skipped';
}

export interface TaskPlan {
  objective: string;
  successCriteria: string[];
  steps: PlanStep[];
  searchQueries: string[];
  startUrls: string[];
  localPaths: string[];
  keywords: string[];
  consequentialActions: string[];
  needsDesktop: boolean;
  revision: number;
}

export interface Task {
  id: string;
  prompt: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  scope: TaskScope;
  plan: TaskPlan | null;
  provider: string | null;
  model: string | null;
  summary: string | null;
  reportPath: string | null;
  error: string | null;
  usage: { inputTokens: number; outputTokens: number };
}

export interface GraphNode {
  id: string;
  taskId: string;
  kind: NodeKind;
  label: string;
  /** URL or absolute path, when the node is a resource. */
  location: string | null;
  status: ResourceStatus | null;
  depth: number;
  score: number;
  parentId: string | null;
  discoveredAt: number;
  discoverySource: string | null;
  attempts: number;
  error: string | null;
  reason: string | null;
  meta: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  taskId: string;
  src: string;
  dst: string;
  kind: EdgeKind;
}

export interface Evidence {
  id: string;
  taskId: string;
  nodeId: string;
  kind: 'passage' | 'finding' | 'verification';
  text: string;
  source: string;
  score: number;
  createdAt: number;
}

export type ActivityKind =
  | 'status'
  | 'plan'
  | 'think' // concise execution explanation, never chain-of-thought
  | 'action'
  | 'observation'
  | 'discovery'
  | 'extraction'
  | 'verification'
  | 'confirmation'
  | 'permission'
  | 'warning'
  | 'error'
  | 'user';

export interface Activity {
  id: string;
  taskId: string;
  kind: ActivityKind;
  title: string;
  detail?: string;
  at: number;
  data?: Record<string, unknown>;
}

export interface ConfirmationRequest {
  id: string;
  taskId: string;
  kind: 'consequential_action' | 'file_changes' | 'permission';
  title: string;
  detail: string;
  items?: string[];
  createdAt: number;
  resolved?: 'approved' | 'rejected';
}

export interface ProviderSettings {
  /** 'claude-code' = Claude via the user's own Claude Code login (no API key). */
  active: 'anthropic' | 'openai' | 'gemini' | 'claude-code' | 'none';
  anthropicModel: string;
  /** Model alias for the Claude Code brain (e.g. opus, sonnet); empty = the CLI's default. */
  claudeCodeModel?: string;
  openaiModel: string;
  geminiModel: string;
  effort: 'low' | 'medium' | 'high';
}

export interface ProviderStatus {
  anthropic: boolean;
  openai: boolean;
  gemini: boolean;
  /** Claude Code CLI installed and signed in. */
  claudeCode?: boolean;
}

export interface AppSettings {
  provider: ProviderSettings;
  defaultLimits: CrawlLimits;
  authorizedDirs: string[];
  requireConfirmation: boolean;
  /** Which Chrome Spidyy operates: its own window/profile, or the user's everyday Chrome. */
  browserMode: 'spidyy' | 'everyday';
  /** Save explored pages into the local Market Knowledge Base as evidence. */
  knowledgeCapture: boolean;
}

export type CapabilityState = 'implemented_tested' | 'implemented' | 'partial' | 'planned' | 'unsupported';

export interface Capability {
  area: string;
  name: string;
  state: CapabilityState;
  note?: string;
}

export interface LiveFrame {
  taskId: string;
  source: 'browser' | 'desktop';
  mime: string;
  data: string; // base64
  url?: string;
  title?: string;
  width: number;
  height: number;
  at: number;
}
