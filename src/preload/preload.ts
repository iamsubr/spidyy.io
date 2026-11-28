// Narrow, typed bridge exposed to the renderer. No generic ipc or Node access is exposed.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('spidyy', {
  connection: (): Promise<{ port: number; token: string } | null> => ipcRenderer.invoke('spidyy:connection'),
  secretStatus: (): Promise<{ anthropic: boolean; openai: boolean; gemini: boolean; encryption: boolean }> => ipcRenderer.invoke('spidyy:secretStatus'),
  setSecret: (provider: 'anthropic' | 'openai' | 'gemini', key: string | null): Promise<boolean> => ipcRenderer.invoke('spidyy:setSecret', provider, key),
  pickFolders: (title?: string): Promise<string[]> => ipcRenderer.invoke('spidyy:pickFolders', title),
  reveal: (p: string): Promise<void> => ipcRenderer.invoke('spidyy:reveal', p),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('spidyy:openExternal', url),
  platform: process.platform,
});
