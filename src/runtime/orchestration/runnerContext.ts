import type { ActivityKind, ConfirmationRequest, PlanStep, Task } from '../../shared/types';
import type { TaskGraph } from '../crawler/graph';
import type { CrawlEngine } from '../crawler/engine';
import type { TabCrawler } from '../crawler/adapters/tabCrawler';
import type { PathGuard } from '../permissions/pathGuard';
import type { FsOperator } from '../computer/filesystem/fsOperator';
import type { BrowserOperator } from '../computer/browser/browserOperator';
import type { ComputerAdapter } from '../computer/desktop/computerAdapter';
import type { Mutex } from '../util/async';
import type { ToolOutput } from '../tools/registry';
import type { Check } from '../verification/verifier';

export interface FinishInput {
  summary: string;
  report_markdown?: string;
  save_report_as?: string;
  verifications: { criterion: string; check: Check }[];
}

/** What tools may use from the running task. Narrow by design. */
export interface RunnerContext {
  readonly task: Task;
  readonly graph: TaskGraph;
  readonly crawl: CrawlEngine;
  readonly tabCrawler: TabCrawler;
  readonly guard: PathGuard;
  readonly fsop: FsOperator;
  readonly browser: BrowserOperator;
  readonly desktop: ComputerAdapter;
  readonly desktopLock: Mutex;
  readonly taskDir: string;
  lastBrowserNode: string | null;
  activity(kind: ActivityKind, title: string, detail?: string, data?: Record<string, unknown>): void;
  checkpoint(): Promise<void>;
  confirm(kind: ConfirmationRequest['kind'], title: string, detail: string, items?: string[], label?: string, force?: boolean): Promise<boolean>;
  askUser(question: string): Promise<string>;
  requestTakeover(reason: string): Promise<string | undefined>;
  updatePlan(steps: Omit<PlanStep, 'id'>[], note: string): void;
  crawlDigest(top: number, full: boolean): string;
  taskNodeId(): string;
  publishDesktopFrame(shot: { data: Buffer; mime: string; width: number; height: number }): void;
  finish(input: FinishInput): Promise<ToolOutput>;
}
