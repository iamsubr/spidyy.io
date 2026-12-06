import { Wordmark } from './Logo';
import { useState } from 'react';
import { act, goSettings, selectTask, useStore } from '../store';
import { bridge } from '../bridge';
import type { Task } from '../../shared/types';

const EXAMPLES = [
  { t: 'Active web research', p: 'Research the leading AI video generation platforms and compare their pricing, features and limitations.' },
  { t: 'Crawl while executing', p: 'Find the best resources for learning AI engineering and create a structured learning plan.' },
  { t: 'Organise local files', p: 'Find all my video editing project files in this folder and organise them by project.', folders: true },
  { t: 'Upload to YouTube', p: 'Find my latest video in this folder, analyse its content, research the topic, write an SEO-optimised YouTube title, description and tags, then upload it through YouTube Studio. Ask me before publishing.', folders: true },
  { t: 'Social media growth', p: 'Audit our YouTube channel: find the topics and videos driving views and subscribers, spot high-impression / low-CTR videos, research what competitors publish, and give me a prioritised growth plan with title and thumbnail experiments.', social: true },
  { t: 'Cross-application', p: 'Find the research document in this folder, extract its key figures, create a presentation in Keynote and save it in my project folder.', folders: true, desktop: true },
];

export function Home() {
  const settings = useStore((s) => s.settings);
  const providers = useStore((s) => s.providers);
  const [prompt, setPrompt] = useState('');
  const [dirs, setDirs] = useState<{ path: string; write: boolean }[]>([]);
  const [domains, setDomains] = useState('');
  const [desktop, setDesktop] = useState(false);
  const [mode, setMode] = useState<'auto' | 'general' | 'social'>('auto');
  const [limits, setLimits] = useState({ maxDepth: settings?.defaultLimits.maxDepth ?? 3, maxResources: settings?.defaultLimits.maxResources ?? 60, maxMinutes: settings?.defaultLimits.maxMinutes ?? 15 });
  const [busy, setBusy] = useState(false);
  const active = settings?.provider.active ?? 'none';
  const modelReady = active === 'claude-code' ? !!providers.claudeCode : active !== 'none' && providers[active as 'anthropic' | 'openai' | 'gemini'];

  const addFolders = async () => {
    const picked = await bridge.pickFolders('Choose folders Spidyy may explore for this task');
    setDirs((d) => [...d, ...picked.filter((p) => !d.some((x) => x.path === p)).map((p) => ({ path: p, write: false }))]);
  };

  const start = async () => {
    if (prompt.trim().length < 3) return;
    setBusy(true);
    try {
      const task = (await act({
        type: 'task.create',
        prompt: prompt.trim(),
        readDirs: dirs.map((d) => d.path),
        writeDirs: dirs.filter((d) => d.write).map((d) => d.path),
        allowedDomains: domains.split(/[\s,]+/).filter(Boolean),
        allowDesktop: desktop,
        mode,
        limits,
      })) as Task;
      setPrompt('');
      selectTask(task.id);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="home">
      <div className="hero">
        <h1>What should <Wordmark /> get done?</h1>
        <p className="sub">Describe the outcome. <Wordmark /> plans, crawls your permitted web and files, operates the browser and apps, and verifies the result — you watch and stay in control.</p>
        <div className="composer">
          <textarea
            autoFocus
            placeholder="e.g. Research the leading AI video generation platforms and compare their pricing, features and limitations"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) start();
            }}
          />
          <div className="composer-scope">
            {dirs.map((d) => (
              <span key={d.path} className={`chip ${d.write ? 'on' : ''}`} title={d.path}>
                📁 <code>{d.path.replace(/^\/Users\/[^/]+/, '~')}</code>
                <button title="Toggle write access" onClick={() => setDirs((all) => all.map((x) => (x.path === d.path ? { ...x, write: !x.write } : x)))}>{d.write ? 'read+write' : 'read-only'}</button>
                <button title="Remove" onClick={() => setDirs((all) => all.filter((x) => x.path !== d.path))}>✕</button>
              </span>
            ))}
            <span className={`chip ${mode === 'social' ? 'on' : ''}`} title="Social media mode adds Spidyy's social media intelligence & execution directive (YouTube, Instagram, LinkedIn, X). Auto picks it when your task mentions those platforms.">
              📣 Mode <button onClick={() => setMode(mode === 'auto' ? 'social' : mode === 'social' ? 'general' : 'auto')}>{mode === 'auto' ? 'auto' : mode === 'social' ? 'social media' : 'general'}</button>
            </span>
            <span className={`chip ${desktop ? 'on' : ''}`}>
              🖥 Desktop control <button onClick={() => setDesktop(!desktop)}>{desktop ? 'allowed' : 'off'}</button>
            </span>
          </div>
          <div className="composer-foot">
            <button className="btn" onClick={addFolders}>＋ Folder access</button>
            <input className="inline-input" style={{ width: 200 }} placeholder="Limit to domains (optional)" value={domains} onChange={(e) => setDomains(e.target.value)} />
            <span className="chip">depth <input className="inline-input" style={{ width: 42 }} type="number" min={0} max={8} value={limits.maxDepth} onChange={(e) => setLimits({ ...limits, maxDepth: Number(e.target.value) })} /></span>
            <span className="chip">pages <input className="inline-input" style={{ width: 54 }} type="number" min={1} max={1000} value={limits.maxResources} onChange={(e) => setLimits({ ...limits, maxResources: Number(e.target.value) })} /></span>
            <span className="chip">min <input className="inline-input" style={{ width: 46 }} type="number" min={1} max={240} value={limits.maxMinutes} onChange={(e) => setLimits({ ...limits, maxMinutes: Number(e.target.value) })} /></span>
            <span className="spacer" />
            <button className="btn primary" disabled={busy || prompt.trim().length < 3} onClick={start}>Start task ⌘↵</button>
          </div>
        </div>
        {!modelReady && (
          <div className="notice">
            {active === 'claude-code' ? <>Claude (your login) is selected but not signed in yet — open Terminal, run <code>claude</code>, type <code>/login</code>, then test it in Settings. Until then tasks stop with a sign-in message. </> : <>No AI model is configured, so <Wordmark /> will run in <b>deterministic crawl mode</b>: real search, crawling and ranked extraction, but no reasoning, planning or app operation. <a href="#" onClick={(e) => (e.preventDefault(), goSettings())}>Add a Claude, OpenAI or Gemini API key</a> for full autonomy.</>}
          </div>
        )}
        <div className="examples">
          {EXAMPLES.map((ex) => (
            <button key={ex.t} className="example" onClick={() => { setPrompt(ex.p); if (ex.desktop) setDesktop(true); if (ex.social) setMode('social'); if (ex.folders && !dirs.length) addFolders(); }}>
              <b>{ex.t}</b>
              {ex.p}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
