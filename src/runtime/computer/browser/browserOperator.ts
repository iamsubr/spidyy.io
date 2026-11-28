// Browser operator: a dedicated, Spidyy-controlled Chrome profile driven by Playwright.
// The window is headed (the user can watch and take over) and also mirrored into the app via a
// CDP screencast. Interaction is semantic-first (element refs from the DOM/accessibility info),
// with coordinates only for user click-forwarding during manual takeover.
import { chromium, type BrowserContext, type CDPSession, type Page, type Browser } from 'playwright';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { Mutex, withTimeout } from '../../util/async';
import { logger } from '../../util/log';
import { COLLECT_GEOMETRY, SPIDER_OVERLAY } from './spiderOverlay';

export interface InteractiveElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  type?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  text: string;
  elements: InteractiveElement[];
  hasPasswordField: boolean;
  captchaSuspected: boolean;
  tabs: { index: number; url: string; title: string; active: boolean }[];
}

export interface FrameSink {
  (frame: { data: string; width: number; height: number; url: string; title: string }): void;
}

const SNAPSHOT_SCRIPT = `(() => {
  const sel = 'a[href], button, input, textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=textbox], [role=combobox], [contenteditable=""], [contenteditable=true], label[for]';
  const out = [];
  let i = 0;
  document.querySelectorAll('[data-spidyy-ref]').forEach(e => e.removeAttribute('data-spidyy-ref'));
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
    const ref = 'e' + (++i);
    el.setAttribute('data-spidyy-ref', ref);
    const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    out.push({
      ref, tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || ({A:'link',BUTTON:'button',INPUT:'input',TEXTAREA:'textbox',SELECT:'select',SUMMARY:'button',LABEL:'label'})[el.tagName] || 'element',
      name, type: el.getAttribute('type') || undefined,
      value: (el.tagName === 'INPUT' && el.type !== 'password') || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ? String(el.value || '').slice(0, 200) : undefined,
      href: el.tagName === 'A' ? el.href : undefined,
      disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined,
    });
    if (out.length >= 250) break;
  }
  const main = document.querySelector('main, [role=main], article') || document.body;
  const text = (main ? main.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 20000);
  const bodyText = (document.body ? document.body.innerText : '').slice(0, 5000).toLowerCase();
  return {
    elements: out, text,
    hasPasswordField: !!document.querySelector('input[type=password]'),
    captchaSuspected: !!document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], #captcha, .g-recaptcha') || /verify you are (a )?human|unusual traffic|are you a robot/.test(bodyText),
  };
})()`;

export class BrowserOperator {
  private context: BrowserContext | null = null;
  private headless: Browser | null = null;
  private headlessCtx: BrowserContext | null = null;
  private active: Page | null = null;
  private cdp: CDPSession | null = null;
  private sinks = new Set<FrameSink>();
  private launching: Promise<BrowserContext> | null = null;
  readonly lock = new Mutex();
  history: { url: string; title: string; at: number }[] = [];

  /** 'spidyy' = Spidyy's own Chrome window/profile; 'everyday' = the user's normal Chrome (their logins). */
  private everyday: Browser | null = null;
  /** In everyday mode Spidyy only ever sees and drives tabs it opened itself. */
  private ownPages = new Set<Page>();

  constructor(private profileDir: string, private downloadsDir: string, private opts: { headless?: boolean; mode?: () => 'spidyy' | 'everyday' } = {}) {}

  get mode(): 'spidyy' | 'everyday' {
    return this.opts.mode?.() ?? 'spidyy';
  }

  /** Where Chrome writes its DevTools endpoint after the user enables remote debugging at chrome://inspect/#remote-debugging. */
  static everydayPortFile(): string {
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort');
    if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'DevToolsActivePort');
    return path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort');
  }

  private isOwn(p: Page): boolean {
    return this.mode !== 'everyday' || this.ownPages.has(p);
  }

  private pagesForAgent(): Page[] {
    if (!this.context) return [];
    return this.context.pages().filter((p) => this.isOwn(p) && !p.isClosed());
  }

  /** Connects to the user's everyday Chrome and opens Spidyy's own tab in it. */
  private async connectEveryday(): Promise<BrowserContext> {
    const file = BrowserOperator.everydayPortFile();
    let endpoint = 'ws://127.0.0.1:9222/devtools/browser'; // Chrome's default when remote debugging is switched on
    try {
      const [port, wsPath] = fs.readFileSync(file, 'utf8').trim().split('\n');
      endpoint = `ws://127.0.0.1:${port.trim()}${(wsPath || '/devtools/browser').trim()}`;
    } catch (e) {
      // Missing (not enabled) or unreadable (e.g. sandboxed launch): try the default address.
      logger.info('DevToolsActivePort unavailable, trying default endpoint', { reason: (e as NodeJS.ErrnoException).code });
    }
    let browser: Browser;
    try {
      browser = await withTimeout(chromium.connectOverCDP(endpoint, { timeout: 120000 }), 125000, 'Waiting for you to click “Allow” in Chrome');
    } catch (e) {
      throw new Error(`Could not connect to your Chrome (${(e as Error).message.split('\n')[0]}). Make sure Chrome is open, remote debugging is on at chrome://inspect/#remote-debugging, and click “Allow” when Chrome asks.`);
    }
    browser.on('disconnected', () => {
      this.everyday = null;
      this.context = null;
      this.active = null;
      this.cdp = null;
      this.ownPages.clear();
    });
    this.everyday = browser;
    const ctx = browser.contexts()[0] ?? (await browser.newContext());
    // Popups opened from Spidyy's tabs also belong to Spidyy.
    ctx.on('page', (p) => {
      const opener = p.opener();
      opener.then((o) => o && this.ownPages.has(o) && this.ownPages.add(p)).catch(() => undefined);
    });
    return ctx;
  }

  onFrame(sink: FrameSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  isOpen(): boolean {
    return !!this.context;
  }

  async ensure(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (this.launching) return this.launching;
    this.launching = (async () => {
      if (this.mode === 'everyday') {
        const ctx = await this.connectEveryday();
        this.context = ctx;
        const tab = await ctx.newPage();
        this.ownPages.add(tab);
        this.active = tab;
        await tab.bringToFront().catch(() => undefined);
        await this.attachScreencast(tab);
        return ctx;
      }
      fs.mkdirSync(this.profileDir, { recursive: true });
      fs.mkdirSync(this.downloadsDir, { recursive: true });
      const base = {
        headless: this.opts.headless ?? process.env.SPIDYY_HEADLESS === '1',
        viewport: { width: 1280, height: 800 },
        acceptDownloads: true,
        bypassCSP: true, // lets the in-page spider overlay render on pages with strict CSP
        downloadsPath: this.downloadsDir,
        args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
      };
      let ctx: BrowserContext;
      try {
        ctx = await chromium.launchPersistentContext(this.profileDir, { ...base, channel: 'chrome' });
      } catch (e) {
        logger.warn('Chrome channel unavailable, falling back to bundled Chromium', { error: String(e) });
        ctx = await chromium.launchPersistentContext(this.profileDir, base);
      }
      ctx.on('close', () => {
        this.context = null;
        this.active = null;
        this.cdp = null;
      });
      ctx.on('page', (p) => {
        p.on('framenavigated', (f) => {
          if (f === p.mainFrame()) this.history.push({ url: p.url(), title: '', at: Date.now() });
        });
      });
      this.context = ctx;
      const pages = ctx.pages();
      this.active = pages[0] || (await ctx.newPage());
      await this.attachScreencast(this.active);
      return ctx;
    })();
    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  async page(): Promise<Page> {
    await this.ensure();
    if (!this.active || this.active.isClosed()) {
      const pages = this.pagesForAgent();
      this.active = pages[pages.length - 1] || (await this.context!.newPage());
      this.ownPages.add(this.active);
      await this.attachScreencast(this.active);
    }
    return this.active;
  }

  private async attachScreencast(page: Page): Promise<void> {
    try {
      if (this.cdp) await this.cdp.detach().catch(() => undefined);
      const cdp = await page.context().newCDPSession(page);
      this.cdp = cdp;
      cdp.on('Page.screencastFrame', async (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
        const url = page.url();
        const title = await page.title().catch(() => '');
        for (const s of this.sinks) s({ data: f.data, width: f.metadata.deviceWidth, height: f.metadata.deviceHeight, url, title });
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2 });
    } catch (e) {
      logger.warn('screencast unavailable', { error: String(e) });
    }
  }

  async navigate(url: string): Promise<{ url: string; title: string; status: number | null }> {
    const page = await this.page();
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    return { url: page.url(), title: await page.title(), status: resp?.status() ?? null };
  }

  /** Last snapshot's element descriptions, used to re-find elements after dynamic re-renders. */
  private lastElements = new Map<string, InteractiveElement>();

  async snapshot(): Promise<PageSnapshot> {
    const page = await this.page();
    const res = (await withTimeout(page.evaluate(SNAPSHOT_SCRIPT), 10000, 'snapshot')) as Omit<PageSnapshot, 'url' | 'title' | 'tabs'>;
    this.lastElements = new Map(res.elements.map((e) => [e.ref, e]));
    return { ...res, url: page.url(), title: await page.title(), tabs: await this.tabs() };
  }

  async tabs(): Promise<PageSnapshot['tabs']> {
    if (!this.context) return [];
    return Promise.all(
      this.pagesForAgent().map(async (p, index) => ({ index, url: p.url(), title: await p.title().catch(() => ''), active: p === this.active })),
    );
  }

  async switchTab(index: number): Promise<void> {
    await this.ensure();
    const p = this.pagesForAgent()[index];
    if (!p) throw new Error(`No tab ${index}`);
    this.active = p;
    await p.bringToFront();
    await this.attachScreencast(p);
  }

  async newTab(url?: string): Promise<void> {
    await this.ensure();
    const p = await this.context!.newPage();
    this.ownPages.add(p);
    this.active = p;
    await this.attachScreencast(p);
    if (url) await this.navigate(url);
  }

  private async locate(ref: string) {
    const page = await this.page();
    const clean = ref.replace(/"/g, '');
    const loc = page.locator(`[data-spidyy-ref="${clean}"]`).first();
    if ((await loc.count()) > 0) return loc;
    // Single-page apps (YouTube, Gmail, …) re-render and drop our markers. Re-snapshot and find
    // the same element again by its role + accessible name from the previous snapshot.
    const prev = this.lastElements.get(clean);
    if (prev && prev.name) {
      const fresh = (await page.evaluate(SNAPSHOT_SCRIPT)) as { elements: InteractiveElement[] };
      const match = fresh.elements.find((e) => e.name === prev.name && e.role === prev.role && e.tag === prev.tag) || fresh.elements.find((e) => e.name === prev.name);
      if (match) {
        this.lastElements.set(clean, match);
        logger.info('re-found element after re-render', { ref: clean, as: match.ref, name: prev.name.slice(0, 60) });
        return page.locator(`[data-spidyy-ref="${match.ref}"]`).first();
      }
    }
    throw new Error(`Element ${ref} not found — take a fresh snapshot (the page may have changed).`);
  }

  async describe(ref: string): Promise<{ name: string; tag: string; type: string | null; isPassword: boolean }> {
    const loc = await this.locate(ref);
    return loc.evaluate((el: Element) => {
      const h = el as HTMLInputElement;
      return {
        name: (el.getAttribute('aria-label') || (el as HTMLElement).innerText || h.value || el.getAttribute('placeholder') || '').trim().slice(0, 120),
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type'),
        isPassword: el.tagName === 'INPUT' && h.type === 'password',
      };
    });
  }

  private async highlight(ref: string): Promise<void> {
    const loc = await this.locate(ref);
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
    await loc
      .evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        const d = document.createElement('div');
        d.style.cssText = `position:fixed;left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;border:2px solid #7c5cff;border-radius:6px;box-shadow:0 0 0 4px rgba(124,92,255,.25);z-index:2147483647;pointer-events:none;transition:opacity .4s`;
        document.documentElement.appendChild(d);
        setTimeout(() => (d.style.opacity = '0'), 700);
        setTimeout(() => d.remove(), 1200);
      })
      .catch(() => undefined);
    await new Promise((r) => setTimeout(r, 350));
  }

  async click(ref: string): Promise<{ url: string; title: string }> {
    const loc = await this.locate(ref);
    await this.highlight(ref);
    const page = await this.page();
    const popup = this.context!.waitForEvent('page', { timeout: 1500 }).catch(() => null);
    await loc.click({ timeout: 10000 });
    const newPage = await popup;
    if (newPage) this.ownPages.add(newPage);
    if (newPage) {
      this.active = newPage;
      await newPage.waitForLoadState('domcontentloaded').catch(() => undefined);
      await this.attachScreencast(newPage);
    }
    await (newPage || page).waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 600));
    const p = await this.page();
    return { url: p.url(), title: await p.title() };
  }

  async type(ref: string, text: string, opts: { submit?: boolean; clear?: boolean } = {}): Promise<void> {
    const info = await this.describe(ref);
    if (info.isPassword) throw new Error('Refusing to type into a password field. Ask the user to sign in themselves (take control).');
    const loc = await this.locate(ref);
    await this.highlight(ref);
    if (opts.clear !== false) await loc.fill('', { timeout: 5000 }).catch(() => undefined);
    await loc.pressSequentially(text, { delay: 8, timeout: Math.max(10000, text.length * 30) });
    if (opts.submit) {
      await loc.press('Enter');
      const page = await this.page();
      await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => undefined);
    }
  }

  async readValue(ref: string): Promise<string> {
    const loc = await this.locate(ref);
    return loc.evaluate((el: Element) => {
      const h = el as HTMLInputElement;
      if (h.type === 'password') return '[password]';
      return 'value' in h ? String(h.value) : (el as HTMLElement).innerText;
    });
  }

  async select(ref: string, value: string): Promise<void> {
    const loc = await this.locate(ref);
    await this.highlight(ref);
    await loc.selectOption({ label: value }).catch(() => loc.selectOption(value));
  }

  async setFiles(ref: string, files: string[]): Promise<void> {
    const loc = await this.locate(ref);
    await loc.setInputFiles(files);
  }

  /** Clicks something that opens a native file chooser, then supplies the file(s). */
  async clickAndChooseFiles(ref: string, files: string[]): Promise<void> {
    const page = await this.page();
    const loc = await this.locate(ref);
    await this.highlight(ref);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), loc.click()]);
    await chooser.setFiles(files);
  }

  /** Types with the keyboard into whatever has focus (canvas editors like Google Docs/Sheets). */
  async keyboardType(text: string): Promise<{ focused: string }> {
    const page = await this.page();
    const focused = await page.evaluate(() => {
      // Look through iframes (Docs routes keystrokes through a hidden iframe).
      let el: Element | null = document.activeElement;
      while (el && el.tagName === 'IFRAME') {
        try {
          el = (el as HTMLIFrameElement).contentDocument?.activeElement ?? null;
        } catch {
          break;
        }
      }
      const i = el as HTMLInputElement | null;
      if (i && i.tagName === 'INPUT' && i.type === 'password') return 'PASSWORD';
      return el ? el.tagName.toLowerCase() + (el.getAttribute('aria-label') ? ` “${el.getAttribute('aria-label')}”` : '') : 'none';
    });
    if (focused === 'PASSWORD') throw new Error('Refusing to type: a password field has focus. Ask the user to sign in themselves.');
    await page.keyboard.type(text, { delay: 35 });
    return { focused };
  }

  async press(key: string): Promise<void> {
    const page = await this.page();
    await page.keyboard.press(key);
  }

  async scroll(direction: 'up' | 'down', amount = 700): Promise<void> {
    const page = await this.page();
    await page.mouse.wheel(0, direction === 'down' ? amount : -amount);
    await new Promise((r) => setTimeout(r, 400));
  }

  async back(): Promise<void> {
    const page = await this.page();
    await page.goBack({ timeout: 15000 }).catch(() => undefined);
  }

  async screenshot(): Promise<Buffer> {
    const page = await this.page();
    return page.screenshot({ type: 'jpeg', quality: 70 });
  }

  /** Used during manual takeover: forwards a click from the live view (viewport coordinates). */
  async userClick(x: number, y: number): Promise<void> {
    const page = await this.page();
    await page.mouse.click(x, y);
  }

  async bringToFront(): Promise<void> {
    const page = await this.page();
    await page.bringToFront();
  }

  async currentUrl(): Promise<string | null> {
    if (!this.active || this.active.isClosed()) return null;
    return this.active.url();
  }

  // ---------- in-tab crawl visualisation ----------
  async ensureSpider(): Promise<void> {
    const page = await this.page();
    await page.evaluate(SPIDER_OVERLAY).catch(() => undefined);
  }

  /** Calls the spider overlay API in the page (visit/extract/hud/moveTo). Never throws. */
  async spider(method: 'visit' | 'extract' | 'hud' | 'moveTo' | 'speed', arg: unknown): Promise<void> {
    const page = await this.page();
    await page
      .evaluate(([m, a]) => {
        const sp = (window as unknown as { __spidyy?: Record<string, (x: unknown, y?: unknown) => unknown> }).__spidyy;
        if (!sp) return;
        if (m === 'moveTo') sp.moveTo((a as number[])[0], (a as number[])[1]);
        else sp[m as string](a);
      }, [method, arg] as const)
      .catch(() => undefined);
  }

  async geometry(): Promise<{ links: { href: string; text: string; x: number; y: number; w: number; h: number }[]; blocks: { text: string; x: number; y: number; w: number; h: number }[]; docHeight: number; vh: number; vw: number; captcha: boolean }> {
    const page = await this.page();
    return page.evaluate(COLLECT_GEOMETRY);
  }

  /** Smoothly scrolls so document-y is in the upper-middle of the viewport (only if needed). */
  async scrollIntoView(y: number, vh: number): Promise<boolean> {
    const page = await this.page();
    return page
      .evaluate(([yy, h]) => {
        const top = window.scrollY;
        if (yy > top + h * 0.15 && yy < top + h * 0.7) return false;
        window.scrollTo({ top: Math.max(0, yy - h * 0.4), behavior: 'smooth' });
        return true;
      }, [y, vh] as const)
      .catch(() => false);
  }

  /** Finds the page's own search box (generic heuristics) and returns its document rect. */
  async findSearchBox(): Promise<{ x: number; y: number; w: number; h: number; label: string } | null> {
    const page = await this.page();
    return page.evaluate(() => {
      const sels = ['input[type=search]', 'input[name=search_query]', 'input[name=q]', 'input[name*=search i]', '[role=searchbox]', 'input[placeholder*=search i]', 'input[aria-label*=search i]', '[role=search] input', 'input[role=combobox]', 'textarea[name=q]'];
      for (const sel of sels) {
        for (const el of Array.from(document.querySelectorAll(sel)) as HTMLElement[]) {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          if (r.width < 20 || r.height < 8 || st.visibility === 'hidden' || st.display === 'none') continue;
          document.querySelectorAll('[data-spidyy-search]').forEach((e) => e.removeAttribute('data-spidyy-search'));
          el.setAttribute('data-spidyy-search', '1');
          return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height, label: el.getAttribute('placeholder') || el.getAttribute('aria-label') || 'Search' };
        }
      }
      return null;
    });
  }

  /** Types into the search box found by findSearchBox() like a person, then submits with Enter. */
  async submitSearch(query: string): Promise<void> {
    const page = await this.page();
    const box = page.locator('[data-spidyy-search="1"]').first();
    await box.click({ timeout: 8000 });
    await box.fill('');
    await box.pressSequentially(query, { delay: 90 });
    await new Promise((r) => setTimeout(r, 400));
    await box.press('Enter');
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => undefined);
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1200));
  }

  async html(): Promise<string> {
    const page = await this.page();
    return page.content();
  }

  async pageText(): Promise<string> {
    const page = await this.page();
    return page.evaluate(() => (document.body ? document.body.innerText : ''));
  }

  async waitForDownload(timeoutMs = 60000): Promise<string> {
    const page = await this.page();
    const dl = await page.waitForEvent('download', { timeout: timeoutMs });
    const target = path.join(this.downloadsDir, dl.suggestedFilename());
    await dl.saveAs(target);
    return target;
  }

  // ---------- background (headless) rendering for the crawler ----------
  async renderHeadless(url: string, timeoutMs = 20000): Promise<{ html: string; finalUrl: string; status: number | null }> {
    if (!this.headlessCtx) {
      try {
        this.headless = await chromium.launch({ channel: 'chrome', headless: true });
      } catch {
        this.headless = await chromium.launch({ headless: true });
      }
      this.headlessCtx = await this.headless.newContext({ javaScriptEnabled: true, acceptDownloads: false });
    }
    const page = await this.headlessCtx.newPage();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
      return { html: await page.content(), finalUrl: page.url(), status: resp?.status() ?? null };
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /** Forgets the current browser connection (used when the browser mode changes). */
  async reset(): Promise<void> {
    if (this.everyday) {
      // Close only Spidyy's own tabs; never the user's browser or their other tabs.
      for (const p of this.ownPages) await p.close().catch(() => undefined);
      this.everyday = null;
    } else await this.context?.close().catch(() => undefined);
    this.context = null;
    this.active = null;
    this.cdp = null;
    this.ownPages.clear();
  }

  async close(): Promise<void> {
    if (this.everyday) {
      await this.reset();
      await this.headlessCtx?.close().catch(() => undefined);
      await this.headless?.close().catch(() => undefined);
      this.headless = null;
      this.headlessCtx = null;
      return;
    }
    await this.context?.close().catch(() => undefined);
    await this.headlessCtx?.close().catch(() => undefined);
    await this.headless?.close().catch(() => undefined);
    this.context = null;
    this.headless = null;
    this.headlessCtx = null;
  }
}
