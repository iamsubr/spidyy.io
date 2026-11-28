// Electron main process. Responsibilities: window lifecycle, spawning the local runtime as an
// isolated child process, OS-keychain-encrypted API key storage (safeStorage), folder pickers.
// The renderer has no Node access; it talks to the runtime over an authenticated localhost
// WebSocket and to this process through a narrow preload bridge.
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, session } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let win: BrowserWindow | null = null;
let runtime: ChildProcess | null = null;
let connection: { port: number; token: string } | null = null;
// Development only: a fixed token/port lets local tools (CLI, tests) drive the running app.
const devToken = !app.isPackaged ? process.env.SPIDYY_DEV_TOKEN : undefined;
const token = devToken || randomBytes(24).toString('hex');
const devUrl = process.env.SPIDYY_DEV_URL;

const dataDir = () => app.getPath('userData');
const secretsFile = () => path.join(dataDir(), 'secrets.json');

type Provider = 'anthropic' | 'openai' | 'gemini';

function readSecrets(): Partial<Record<Provider, string>> {
  try {
    const raw = JSON.parse(fs.readFileSync(secretsFile(), 'utf8')) as Record<string, string>;
    const out: Partial<Record<Provider, string>> = {};
    for (const k of ['anthropic', 'openai', 'gemini'] as Provider[]) {
      if (raw[k]) out[k] = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(raw[k], 'base64')) : '';
    }
    return out;
  } catch {
    return {};
  }
}

function writeSecret(provider: Provider, key: string | null) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption (Keychain) is unavailable; refusing to store the key in plain text.');
  let raw: Record<string, string> = {};
  try {
    raw = JSON.parse(fs.readFileSync(secretsFile(), 'utf8'));
  } catch {
    /* new file */
  }
  if (key) raw[provider] = safeStorage.encryptString(key).toString('base64');
  else delete raw[provider];
  fs.writeFileSync(secretsFile(), JSON.stringify(raw), { mode: 0o600 });
}

function startRuntime(): Promise<{ port: number; token: string }> {
  const entry = path.join(__dirname, '..', 'runtime', 'server.js');
  const helper = app.isPackaged ? path.join(process.resourcesPath, 'spidyy-helper') : path.join(__dirname, '..', 'native', 'spidyy-helper');
  const secrets = readSecrets();
  return new Promise((resolve, reject) => {
    runtime = fork(entry, [], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        SPIDYY_TOKEN: token,
        SPIDYY_DATA_DIR: dataDir(),
        SPIDYY_HELPER: helper,
        SPIDYY_PORT: devToken && process.env.SPIDYY_DEV_PORT ? process.env.SPIDYY_DEV_PORT : '0',
        // Keys go to the child via IPC below, not via environment/argv.
        ANTHROPIC_API_KEY: '',
        OPENAI_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    runtime.stderr?.on('data', (d) => process.stderr.write(`[runtime] ${d}`));
    runtime.on('message', (m: { type?: string; port?: number }) => {
      if (m?.type === 'ready' && m.port) {
        runtime!.send({ type: 'secrets', secrets });
        resolve({ port: m.port, token });
      }
    });
    runtime.on('exit', (code) => {
      if (!connection) reject(new Error(`runtime exited with code ${code}`));
      runtime = null;
      if (connection && !quitting) dialog.showErrorBox('Spidyy runtime stopped', `The local runtime exited (code ${code}). Restart Spidyy.`);
    });
  });
}

let quitting = false;

async function createWindow() {
  win = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1100,
    minHeight: 700,
    title: 'Spidyy',
    backgroundColor: '#0b0c10',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!devUrl || !url.startsWith(devUrl)) e.preventDefault();
  });
  if (devUrl) await win.loadURL(devUrl);
  else await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  const icon = path.join(__dirname, '..', '..', 'assets', 'icon.png');
  if (process.platform === 'darwin' && fs.existsSync(icon)) app.dock?.setIcon(icon);
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          `default-src 'self'; script-src 'self'${devUrl ? " 'unsafe-inline' 'unsafe-eval'" : ''}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self' ws://127.0.0.1:* ${devUrl ? 'ws://localhost:* http://localhost:*' : ''}`,
        ],
      },
    });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  ipcMain.handle('spidyy:connection', () => connection);
  ipcMain.handle('spidyy:secretStatus', () => {
    const s = readSecrets();
    return { anthropic: !!s.anthropic, openai: !!s.openai, gemini: !!s.gemini, encryption: safeStorage.isEncryptionAvailable() };
  });
  ipcMain.handle('spidyy:setSecret', (_e, provider: Provider, key: string | null) => {
    if (provider !== 'anthropic' && provider !== 'openai' && provider !== 'gemini') throw new Error('unknown provider');
    if (key !== null && (typeof key !== 'string' || key.length < 10 || key.length > 400)) throw new Error('invalid key');
    writeSecret(provider, key ? key.trim() : null);
    runtime?.send({ type: 'secrets', secrets: { [provider]: key ? key.trim() : null } }); // null (not undefined) survives IPC and means “removed”
    return true;
  });
  ipcMain.handle('spidyy:pickFolders', async (_e, title?: string) => {
    const r = await dialog.showOpenDialog(win!, { title: typeof title === 'string' ? title : 'Choose folders Spidyy may access', properties: ['openDirectory', 'multiSelections', 'createDirectory'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('spidyy:reveal', (_e, p: string) => {
    if (typeof p === 'string' && path.isAbsolute(p) && fs.existsSync(p)) shell.showItemInFolder(p);
  });
  ipcMain.handle('spidyy:openExternal', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
  });

  try {
    connection = await startRuntime();
  } catch (e) {
    dialog.showErrorBox('Spidyy could not start', String(e));
    app.quit();
    return;
  }
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  runtime?.kill('SIGTERM');
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
