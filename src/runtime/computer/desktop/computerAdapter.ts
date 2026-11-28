// ComputerAdapter — the operating-system abstraction. Engines depend on this interface only.
export interface AppInfo { name: string; bundleId?: string; pid: number; active?: boolean }
export interface WindowInfo { owner: string; title: string; pid: number; bounds: { X?: number; Y?: number; Width?: number; Height?: number } }
export interface AxNode {
  i: number;
  d: number;
  role: string;
  title?: string;
  value?: string;
  help?: string;
  frame?: { x: number; y: number; w: number; h: number };
  actions?: string[];
}
export interface DesktopPermissions { accessibility: boolean | null; screenRecording: boolean | null; helperAvailable: boolean; notes: string[] }

export interface ComputerAdapter {
  readonly platform: string;
  permissions(): Promise<DesktopPermissions>;
  requestPermissions(): Promise<DesktopPermissions>;
  screenshot(): Promise<{ data: Buffer; mime: string; width: number; height: number }>;
  screenSize(): Promise<{ width: number; height: number; scale: number }>;
  frontmostApp(): Promise<AppInfo>;
  runningApps(): Promise<AppInfo[]>;
  windows(): Promise<WindowInfo[]>;
  accessibilityTree(pid: number, maxNodes?: number): Promise<AxNode[]>;
  pressElement(pid: number, index: number): Promise<void>;
  setElementValue(pid: number, index: number, text: string): Promise<void>;
  click(x: number, y: number, opts?: { count?: number; right?: boolean }): Promise<void>;
  scroll(dy: number): Promise<void>;
  typeText(text: string): Promise<void>;
  keyCombo(combo: string): Promise<void>;
  launchApp(name: string): Promise<void>;
  activate(pid: number): Promise<void>;
  openFile(path: string, app?: string): Promise<void>;
  videoFrames(videoPath: string, outDir: string, count: number): Promise<{ duration: number; frames: { path: string; t: number }[] }>;
}

export class UnsupportedPlatformError extends Error {}
