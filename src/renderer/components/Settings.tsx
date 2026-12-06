import { Wordmark } from './Logo';
import { useEffect, useState } from 'react';
import { act, setPermissions, setProviders, toast, useStore } from '../store';
import { bridge } from '../bridge';
import type { Command, SystemPermissions } from '../../shared/protocol';
import type { CapabilityState } from '../../shared/types';

const CAP_LABEL: Record<CapabilityState, string> = { implemented_tested: 'tested', implemented: 'implemented', partial: 'partial', planned: 'planned', unsupported: 'unsupported' };

export function Settings() {
  const settings = useStore((s) => s.settings);
  const providers = useStore((s) => s.providers);
  const perms = useStore((s) => s.permissions);
  const caps = useStore((s) => s.capabilities);
  const [keys, setKeys] = useState({ anthropic: '', openai: '', gemini: '' });
  const [testing, setTesting] = useState(false);
  const [encryption, setEncryption] = useState<boolean | null>(null);
  useEffect(() => {
    bridge.secretStatus().then((s) => { setEncryption(s.encryption); setProviders({ anthropic: s.anthropic, openai: s.openai, gemini: s.gemini }); }).catch(() => undefined);
  }, []);
  if (!settings) return null;
  const p = settings.provider;
  const update = (patch: Extract<Command, { type: 'settings.update' }>['settings']) => act({ type: 'settings.update', settings: patch });

  const [keyNote, setKeyNote] = useState<{ provider: string; ok: boolean; text: string } | null>(null);
  const saveKey = async (provider: 'anthropic' | 'openai' | 'gemini', remove = false) => {
    const value = keys[provider].trim();
    if (!remove && !value) {
      setKeyNote({ provider, ok: false, text: 'Paste your key into the box first.' });
      return;
    }
    if (!remove && provider === 'anthropic' && value.startsWith('AIza')) {
      setKeyNote({ provider, ok: false, text: 'This is a Google Gemini key — paste it into “Gemini API key” below instead.' });
      return;
    }
    if (!remove && provider === 'anthropic' && !value.startsWith('sk-ant-')) {
      setKeyNote({ provider, ok: false, text: 'That does not look like an Anthropic API key (they start with “sk-ant-”). Create one at console.anthropic.com → API Keys.' });
      return;
    }
    if (!remove && provider === 'gemini' && !value.startsWith('AIza')) {
      setKeyNote({ provider, ok: false, text: 'That does not look like a Google Gemini API key (they start with “AIza”). Create one at aistudio.google.com → Get API key.' });
      return;
    }
    if (!remove && provider === 'anthropic' && value.startsWith('AIza')) {
      setKeyNote({ provider, ok: false, text: 'This is a Google Gemini key — paste it into “Gemini API key” below instead.' });
      return;
    }
    try {
      await bridge.setSecret(provider, remove ? null : value);
      setKeys({ ...keys, [provider]: '' });
      const st = await bridge.secretStatus();
      setProviders({ anthropic: st.anthropic, openai: st.openai, gemini: st.gemini });
      setKeyNote({ provider, ok: true, text: remove ? 'Key removed.' : 'Key saved — encrypted with the macOS Keychain. Click “Test connection”.' });
    } catch (e) {
      setKeyNote({ provider, ok: false, text: (e as Error).message });
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const r = (await act({ type: 'provider.test' })) as { model: string; reply: string };
      toast(`✓ ${r.model} replied: ${r.reply}`);
    } catch {
      /* toast shown by act */
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="settings">
      <div className="settings-inner">
        <div className="card">
          <h2>AI model</h2>
          <p className="help"><Wordmark /> uses an authorised model API as its reasoning layer. Keys are encrypted with the OS keychain, held only by the local runtime, and never sent to web pages or included in prompts. A Claude.ai or ChatGPT subscription does not by itself grant API access.</p>
          <div className="field">
            <label>Active provider</label>
            <div className="seg">
              {(['claude-code', 'anthropic', 'openai', 'gemini', 'none'] as const).map((k) => (
                <button key={k} className={p.active === k ? 'on' : ''} onClick={() => update({ provider: { active: k } })}>{k === 'claude-code' ? 'Claude (your login)' : k === 'anthropic' ? 'Anthropic Claude' : k === 'openai' ? 'OpenAI GPT' : k === 'gemini' ? 'Google Gemini' : 'None (crawl mode)'}</button>
              ))}
            </div>
          </div>
          {p.active === 'claude-code' && (
            <div className="field">
              <label>Claude (your login) {providers.claudeCode ? '✓' : ''}</label>
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                {providers.claudeCode ? (
                  <span style={{ color: 'var(--ok)' }}>Signed in. Tasks are reasoned by Claude through your Claude Code login — no API key. Claude only gets Spidyy's tools (no shell), and approvals still happen here.</span>
                ) : (
                  <span style={{ color: 'var(--warn)' }}>Not signed in yet. Open Terminal and run <code>claude</code>, type <code>/login</code> and sign in with your Claude account, then press <b>Test connection</b>.</span>
                )}
              </div>
            </div>
          )}
          {p.active === 'claude-code' && (
            <div className="field">
              <label>Claude model (optional)</label>
              <input type="text" placeholder="default — or opus, sonnet, haiku" defaultValue={p.claudeCodeModel || ''} onBlur={(e) => e.target.value !== (p.claudeCodeModel || '') && update({ provider: { claudeCodeModel: e.target.value.trim() } })} />
            </div>
          )}
          <div className="field">
            <label>Anthropic API key {providers.anthropic ? '✓' : ''}</label>
            <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
              <input type="password" placeholder={providers.anthropic ? '•••••••• stored — paste a new key to replace' : 'sk-ant-…'} value={keys.anthropic} onChange={(e) => setKeys({ ...keys, anthropic: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && saveKey('anthropic')} />
              {keys.anthropic || !providers.anthropic ? <button className="btn primary" disabled={!keys.anthropic.trim()} onClick={() => saveKey('anthropic')}>Save</button> : <button className="btn" onClick={() => saveKey('anthropic', true)}>Remove</button>}
            </div>
            {keyNote?.provider === 'anthropic' && <div style={{ gridColumn: '2', color: keyNote.ok ? 'var(--ok)' : 'var(--warn)', fontSize: 12 }}>{keyNote.text}</div>}
          </div>
          <div className="field">
            <label>Claude model</label>
            <input type="text" defaultValue={p.anthropicModel} onBlur={(e) => e.target.value && e.target.value !== p.anthropicModel && update({ provider: { anthropicModel: e.target.value } })} />
          </div>
          <div className="field">
            <label>OpenAI API key {providers.openai ? '✓' : ''}</label>
            <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
              <input type="password" placeholder={providers.openai ? '•••••••• stored — paste a new key to replace' : 'sk-…'} value={keys.openai} onChange={(e) => setKeys({ ...keys, openai: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && saveKey('openai')} />
              {keys.openai || !providers.openai ? <button className="btn primary" disabled={!keys.openai.trim()} onClick={() => saveKey('openai')}>Save</button> : <button className="btn" onClick={() => saveKey('openai', true)}>Remove</button>}
            </div>
            {keyNote?.provider === 'openai' && <div style={{ gridColumn: '2', color: keyNote.ok ? 'var(--ok)' : 'var(--warn)', fontSize: 12 }}>{keyNote.text}</div>}
          </div>
          <div className="field">
            <label>OpenAI model</label>
            <input type="text" defaultValue={p.openaiModel} onBlur={(e) => e.target.value && e.target.value !== p.openaiModel && update({ provider: { openaiModel: e.target.value } })} />
          </div>
          <div className="field">
            <label>Gemini API key {providers.gemini ? '✓' : ''}</label>
            <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
              <input type="password" placeholder={providers.gemini ? '•••••••• stored — paste a new key to replace' : 'AIza…'} value={keys.gemini} onChange={(e) => setKeys({ ...keys, gemini: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && saveKey('gemini')} />
              {keys.gemini || !providers.gemini ? <button className="btn primary" disabled={!keys.gemini.trim()} onClick={() => saveKey('gemini')}>Save</button> : <button className="btn" onClick={() => saveKey('gemini', true)}>Remove</button>}
            </div>
            {keyNote?.provider === 'gemini' && <div style={{ gridColumn: '2', color: keyNote.ok ? 'var(--ok)' : 'var(--warn)', fontSize: 12 }}>{keyNote.text}</div>}
          </div>
          <div className="field">
            <label>Gemini model</label>
            <input type="text" defaultValue={p.geminiModel} onBlur={(e) => e.target.value && e.target.value !== p.geminiModel && update({ provider: { geminiModel: e.target.value } })} />
          </div>
          <div className="field">
            <label>Reasoning effort</label>
            <div className="seg">
              {(['low', 'medium', 'high'] as const).map((k) => <button key={k} className={p.effort === k ? 'on' : ''} onClick={() => update({ provider: { effort: k } })}>{k}</button>)}
            </div>
          </div>
          <div className="btn-row">
            <button className="btn" disabled={testing || p.active === 'none'} onClick={test}>{testing ? 'Testing…' : 'Test connection'}</button>
            {encryption === false && <span style={{ color: 'var(--warn)' }}>OS encryption unavailable — keys cannot be stored.</span>}
          </div>
        </div>

        <div className="card">
          <h2>Browser</h2>
          <p className="help">Choose which Chrome <Wordmark /> works in. It always opens its own tab and only ever sees and controls the tabs it opened — never your other tabs.</p>
          <div className="field">
            <label>Work in</label>
            <div className="seg">
              <button className={settings.browserMode === 'spidyy' ? 'on' : ''} onClick={() => update({ browserMode: 'spidyy' })}>Spidyy’s own Chrome window</button>
              <button className={settings.browserMode === 'everyday' ? 'on' : ''} onClick={() => update({ browserMode: 'everyday' })}>My everyday Chrome</button>
            </div>
          </div>
          {settings.browserMode === 'everyday' && (
            <ol className="help" style={{ paddingLeft: 18, margin: '0 0 12px', lineHeight: 1.7 }}>
              <li>Open Chrome (version 144 or newer) and go to <code>chrome://inspect/#remote-debugging</code>.</li>
              <li>Turn remote debugging <b>on</b>.</li>
              <li>Click <b>Connect &amp; test</b> below, then click <b>Allow</b> in the dialog Chrome shows. Chrome shows that dialog each time <Wordmark /> connects, and a “controlled by automated test software” banner while it works.</li>
              <li>Your logins are used as they are — <Wordmark /> never reads or copies passwords or cookies — but anything a page can do as you, <Wordmark /> can be asked to do, so consequential actions still need your approval.</li>
            </ol>
          )}
          <div className="btn-row">
            <button className="btn" onClick={async () => { const r = (await act({ type: 'browser.connect' })) as { mode: string }; toast(r.mode === 'everyday' ? '✓ Connected to your Chrome — Spidyy opened its own tab' : '✓ Spidyy’s Chrome window is ready'); }}>Connect &amp; test</button>
          </div>
        </div>

        <div className="card">
          <h2>Computer permissions</h2>
          <p className="help">Desktop control needs macOS permissions granted to <Wordmark />. Browser automation and folder access do not. <Wordmark /> asks for folder access per task.</p>
          <PermRow name="Accessibility" help="Read app interfaces; send keyboard and mouse input" state={perms?.accessibility} />
          <PermRow name="Screen Recording" help="See the desktop to verify actions" state={perms?.screenRecording} />
          <PermRow name="Native helper" help="Bundled Swift helper for macOS APIs" state={perms ? perms.helperAvailable : null} />
          {perms?.notes.map((n) => <p key={n} className="help" style={{ margin: '6px 0' }}>{n}</p>)}
          <div className="btn-row" style={{ marginTop: 8 }}>
            <button className="btn" onClick={async () => setPermissions((await act({ type: 'system.requestPermissions' })) as SystemPermissions)}>Request permissions</button>
            <button className="btn ghost" onClick={async () => setPermissions((await act({ type: 'system.permissions' })) as SystemPermissions)}>Refresh</button>
          </div>
        </div>

        <div className="card">
          <h2>Market knowledge</h2>
          <p className="help">Save pages Spidyy crawls into the local Market Knowledge Base, so prices, launches and complaints build up as history with their evidence. Stored only on this computer. In “My everyday Chrome” mode, signed-in tab pages are never saved.</p>
          <div className="field">
            <label>Save crawled pages</label>
            <div className="seg">
              <button className={settings.knowledgeCapture ? 'on' : ''} onClick={() => update({ knowledgeCapture: true })}>On</button>
              <button className={!settings.knowledgeCapture ? 'on' : ''} onClick={() => update({ knowledgeCapture: false })}>Off</button>
            </div>
          </div>
        </div>

        <div className="card">
          <h2>Safety</h2>
          <p className="help">By default <Wordmark /> asks before any consequential action: publishing, sending, submitting irreversible forms, purchases, payments, deletion or account-setting changes. Purchases, payments and deletions always require approval.</p>
          <div className="field">
            <label>Confirm consequential actions</label>
            <div className="seg">
              <button className={settings.requireConfirmation ? 'on' : ''} onClick={() => update({ requireConfirmation: true })}>Always ask (recommended)</button>
              <button className={!settings.requireConfirmation ? 'on' : ''} onClick={() => confirm('Spidyy will publish, send and submit without asking (purchases, payments and deletions still ask). Continue?') && update({ requireConfirmation: false })}>Only for money & deletion</button>
            </div>
          </div>
        </div>

        <div className="card">
          <h2>Default crawl limits</h2>
          <p className="help"><Wordmark /> never crawls the whole internet or filesystem. These bounds apply to new tasks and can be changed per task.</p>
          {([['maxDepth', 'Max depth'], ['maxResources', 'Max resources explored'], ['maxMinutes', 'Max minutes'], ['concurrency', 'Concurrent fetches'], ['perDomainLimit', 'Max pages per domain'], ['maxDownloadMB', 'Max download (MB)'], ['retryLimit', 'Retries']] as const).map(([k, label]) => (
            <div className="field" key={k}>
              <label>{label}</label>
              <input type="number" defaultValue={settings.defaultLimits[k]} onBlur={(e) => update({ defaultLimits: { [k]: Number(e.target.value) } })} />
            </div>
          ))}
        </div>

        <div className="card">
          <h2>Capability matrix</h2>
          <p className="help">What is implemented and verified on this platform ({bridge.platform}). <Wordmark /> does not claim universal compatibility.</p>
          <table className="grid">
            <thead><tr><th>Area</th><th>Capability</th><th>State</th><th>Note</th></tr></thead>
            <tbody>
              {caps.map((c) => (
                <tr key={c.area + c.name}><td>{c.area}</td><td style={{ whiteSpace: 'normal' }}>{c.name}</td><td><span className={`cap-state ${c.state}`}>{CAP_LABEL[c.state]}</span></td><td style={{ whiteSpace: 'normal' }}>{c.note}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function PermRow({ name, help, state }: { name: string; help: string; state: boolean | null | undefined }) {
  return (
    <div className="perm-row">
      <span className={`dot ${state ? 'ok' : state === false ? 'off' : ''}`} />
      <div className="name">{name}<small>{help}</small></div>
      <span style={{ color: state ? 'var(--ok)' : state === false ? 'var(--err)' : 'var(--text-3)' }}>{state ? 'Granted' : state === false ? 'Not granted' : 'Unavailable'}</span>
    </div>
  );
}
