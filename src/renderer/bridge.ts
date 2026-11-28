// Typed access to the preload bridge (window.spidyy). Falls back gracefully in a plain browser
// (e.g. `vite` preview against a standalone runtime with ?port=&token=).
export interface Bridge {
  connection(): Promise<{ port: number; token: string } | null>;
  secretStatus(): Promise<{ anthropic: boolean; openai: boolean; gemini: boolean; encryption: boolean }>;
  setSecret(provider: 'anthropic' | 'openai' | 'gemini', key: string | null): Promise<boolean>;
  pickFolders(title?: string): Promise<string[]>;
  reveal(p: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  platform: string;
}

declare global {
  interface Window {
    spidyy?: Bridge;
  }
}

const params = new URLSearchParams(location.search);

export const bridge: Bridge = window.spidyy ?? {
  connection: async () => (params.get('port') ? { port: Number(params.get('port')), token: params.get('token') || 'dev-token' } : null),
  secretStatus: async () => ({ anthropic: false, openai: false, gemini: false, encryption: false }),
  setSecret: async () => {
    throw new Error('API keys can only be stored from the desktop app.');
  },
  pickFolders: async () => {
    const p = prompt('Folder path (browser preview mode):');
    return p ? [p] : [];
  },
  reveal: async () => undefined,
  openExternal: async (u) => void window.open(u, '_blank'),
  platform: 'browser',
};
