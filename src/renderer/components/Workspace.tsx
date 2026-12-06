import { Wordmark } from './Logo';
import { useEffect, useMemo, useRef, useState } from 'react';
import { act, useStore, type TaskView } from '../store';
import { bridge } from '../bridge';
import { clock, host, isActive, statusText } from '../util';
import { CrawlMap, colorOf, NodeDrawer } from './CrawlMap';
import { Markdown } from './Markdown';
import type { Activity, ConfirmationRequest, GraphNode, LiveFrame } from '../../shared/types';

export function Workspace() {
  const view = useStore((s) => s.view);
  if (!view) return <div className="conn">Loading task…</div>;
  return (
    <>
      <TopBar view={view} />
      <div className="workspace" key={view.task.id /* remount per task so memoised panels never show another task */}>
        <LivePanel view={view} />
        <ChatPanel view={view} />
        <BottomPanel view={view} />
      </div>
    </>
  );
}

function TopBar({ view }: { view: TaskView }) {
  const t = view.task;
  const id = t.id;
  const paused = t.status === 'paused';
  const takeover = paused && view.activity.slice(-6).some((a) => a.kind === 'user' && a.title.startsWith('You took')) || (paused && view.activity.slice(-4).some((a) => a.data?.takeover));
  return (
    <div className="topbar drag">
      <span className={`dot ${t.status}`} />
      <div className="title" title={t.prompt}>{t.prompt}</div>
      <span className="status-pill">{statusText[t.status]}{t.model ? ` · ${t.model}` : ' · crawl mode'}</span>
      {t.scope.mode === 'social' && <span className="status-pill" title="Social media intelligence & execution mode (directive v2.0)">📣 social media</span>}
      {t.usage.inputTokens > 0 && <span className="status-pill mono" title="Model tokens (input / output)">{Math.round(t.usage.inputTokens / 1000)}k / {Math.round(t.usage.outputTokens / 1000)}k tok</span>}
      <div className="btn-row nodrag">
        {isActive(t.status) && !paused && <button className="btn" onClick={() => act({ type: 'task.pause', taskId: id })}>❚❚ Pause</button>}
        {paused && !takeover && <button className="btn" onClick={() => act({ type: 'task.resume', taskId: id })}>▶ Resume</button>}
        {isActive(t.status) && !paused && <button className="btn" onClick={() => act({ type: 'task.takeover', taskId: id })}>✋ Take control</button>}
        {takeover && <ReturnControl id={id} />}
        {isActive(t.status) && <button className="btn danger" onClick={() => act({ type: 'task.stop', taskId: id })}>■ Stop</button>}
        {!isActive(t.status) && <button className="btn" onClick={() => act({ type: 'task.retry', taskId: id })}>↻ Retry</button>}
        {!isActive(t.status) && <button className="btn ghost" onClick={() => confirm('Delete this task and its local data?') && act({ type: 'task.delete', taskId: id })}>Delete</button>}
      </div>
    </div>
  );
}

function ReturnControl({ id }: { id: string }) {
  const [note, setNote] = useState('');
  return (
    <span className="btn-row">
      <input className="inline-input" placeholder="Note for Spidyy (optional)" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: 200 }} />
      <button className="btn primary" onClick={() => act({ type: 'task.release', taskId: id, note: note || undefined })}>Return control</button>
    </span>
  );
}

function LivePanel({ view }: { view: TaskView }) {
  const frame = useStore((s) => s.frame);
  const paused = view.task.status === 'paused';
  const [age, setAge] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setAge(frame ? Date.now() - frame.at : 0), 1000);
    return () => clearInterval(iv);
  }, [frame]);
  const live = frame && age < 4000 && isActive(view.task.status);
  return (
    <section className="panel">
      <div className="panel-head">
        <span className="label">Live computer</span>
        {frame && <span className="urlbar" title={frame.url}>{frame.source === 'browser' ? `🔒 ${frame.url || ''}` : '🖥 Desktop'}</span>}
      </div>
      <div className="live">
        {frame ? <FrameImage frame={frame} clickable={paused && frame.source === 'browser'} taskId={view.task.id} /> : (
          <div className="live-empty">{isActive(view.task.status) ? <>The <Wordmark /> browser or desktop view appears here as soon as <Wordmark /> starts operating the computer.</> : 'No live view for this task.'}</div>
        )}
        {frame && (
          <div className="live-badge">
            {live && <span className="rec">LIVE</span>}
            {paused && <span>You have control{frame.source === 'browser' ? <> — click here or use the <Wordmark /> window</> : ''}</span>}
          </div>
        )}
      </div>
    </section>
  );
}

function FrameImage({ frame, clickable, taskId }: { frame: LiveFrame; clickable: boolean; taskId: string }) {
  return (
    <img
      className={clickable ? 'clickable' : ''}
      src={`data:${frame.mime};base64,${frame.data}`}
      alt="Live view"
      onClick={(e) => {
        if (!clickable) return;
        const r = (e.target as HTMLImageElement).getBoundingClientRect();
        const x = ((e.clientX - r.left) / r.width) * frame.width;
        const y = ((e.clientY - r.top) / r.height) * frame.height;
        act({ type: 'browser.userClick', taskId, x, y });
      }}
    />
  );
}

function MapTab({ view }: { view: TaskView }) {
  const [deferred, setDeferred] = useState(false);
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ position: 'absolute', right: 10, bottom: 10, zIndex: 3 }}>
        <button className="btn sm" onClick={() => setDeferred(!deferred)}>{deferred ? 'Hide' : 'Show'} deferred</button>
      </div>
      <CrawlMap view={view} showDeferred={deferred} />
    </div>
  );
}

type ChatItem =
  | { kind: 'user'; id: string; text: string; at: number }
  | { kind: 'spidyy'; id: string; text: string; at: number; tone?: 'ok' | 'error' | 'question' | 'plan'; detail?: string }
  | { kind: 'steps'; id: string; steps: Activity[] };

const STEP_ICONS: Partial<Record<Activity['kind'], string>> = { action: '➜', observation: '◉', discovery: '✺', extraction: '❝', verification: '✓', warning: '!', permission: '⚿', confirmation: '?', plan: '☰', status: '●', error: '✕', user: '☺' };

/** Turns the activity stream into a conversation: your messages, Spidyy's replies, and the
 *  concrete steps it took folded in between. */
function buildChat(view: TaskView): ChatItem[] {
  const items: ChatItem[] = [{ kind: 'user', id: 'prompt', text: view.task.prompt, at: view.task.createdAt }];
  const pushStep = (a: Activity) => {
    const last = items[items.length - 1];
    if (last.kind === 'steps') last.steps.push(a);
    else items.push({ kind: 'steps', id: 'g' + a.id, steps: [a] });
  };
  let sawPlan = false;
  for (const a of view.activity) {
    if (a.kind === 'user' && !/^(You took manual control|Control returned)/.test(a.title)) items.push({ kind: 'user', id: a.id, text: a.title, at: a.at });
    else if (a.kind === 'think') items.push({ kind: 'spidyy', id: a.id, text: a.title, at: a.at });
    else if (a.kind === 'confirmation' && a.data?.question) items.push({ kind: 'spidyy', id: a.id, text: a.title.replace(/^Question for you: /, ''), at: a.at, tone: 'question' });
    else if (a.kind === 'plan' && a.title.startsWith('Plan: ') && !sawPlan) {
      sawPlan = true;
      items.push({ kind: 'spidyy', id: a.id, text: 'Here’s my plan:', detail: a.detail, at: a.at, tone: 'plan' });
    } else if (a.kind === 'status' && a.title.startsWith('Completed')) items.push({ kind: 'spidyy', id: a.id, text: a.detail ? `Done — ${a.detail}` : 'Done, and verified.', at: a.at, tone: 'ok' });
    else if (a.kind === 'status' && a.title === 'Failed') items.push({ kind: 'spidyy', id: a.id, text: `I couldn’t finish: ${a.detail || 'unknown error'}`, at: a.at, tone: 'error' });
    else if (a.kind === 'error' && a.title === 'Task failed') continue;
    else pushStep(a);
  }
  return items;
}

function StepGroup({ steps, live }: { steps: Activity[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = open ? steps : live ? steps.slice(-3) : [];
  const last = steps[steps.length - 1];
  return (
    <div className="steps">
      <button className="steps-head" onClick={() => setOpen(!open)}>
        <span className="chev">{open ? '▾' : '▸'}</span>
        {steps.length} step{steps.length === 1 ? '' : 's'}
        {!open && !live && <span className="steps-last"> · {last.title}</span>}
      </button>
      {shown.map((a) => (
        <div key={a.id} className={`step ${a.kind}`}>
          <span className="ic">{STEP_ICONS[a.kind] || '·'}</span>
          <div>
            <div className="tt">{a.title}<span className="tm">{clock(a.at)}</span></div>
            {a.detail && <div className="dd">{a.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

function ChatPanel({ view }: { view: TaskView }) {
  const feedRef = useRef<HTMLDivElement>(null);
  const [msg, setMsg] = useState('');
  const [sending, setSending] = useState(false);
  const stick = useRef(true);
  const pending = view.confirmations.filter((c) => !c.resolved);
  const items = useMemo(() => buildChat(view), [view.version, view.activity.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = isActive(view.task.status);
  const plan = view.task.plan;
  useEffect(() => {
    const el = feedRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items.length, view.activity.length, pending.length]);
  const send = async () => {
    const text = msg.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await act({ type: 'task.message', taskId: view.task.id, text });
      setMsg('');
      stick.current = true;
    } finally {
      setSending(false);
    }
  };
  const lastSteps = [...items].reverse().find((i) => i.kind === 'steps');
  return (
    <section className="panel chat-panel">
      <div className="panel-head">
        <span className="label">Chat with <Wordmark /></span>
        <span className="spacer" />
        {plan && <span className="meta" title={plan.steps.map((s, i) => `${i + 1}. ${s.title}`).join('\n')}>plan v{plan.revision} · {plan.steps.filter((s) => s.status === 'done').length}/{plan.steps.length}</span>}
      </div>
      <div className="chat" ref={feedRef} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
        {items.map((it) =>
          it.kind === 'user' ? (
            <div key={it.id} className="bubble user">{it.text}</div>
          ) : it.kind === 'spidyy' ? (
            <div key={it.id} className={`bubble spidyy ${it.tone || ''}`}>
              <div>{it.text}</div>
              {it.detail && <div className="bubble-detail">{it.detail}</div>}
            </div>
          ) : (
            <StepGroup key={it.id} steps={it.steps} live={active && it === lastSteps} />
          ),
        )}
        {active && !pending.length && view.task.status !== 'awaiting_confirmation' && (
          <div className="typing"><span /><span /><span /> {statusText[view.task.status]}</div>
        )}
        {pending.map((c) => <ConfirmCard key={c.id} c={c} view={view} />)}
      </div>
      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea
          rows={2}
          placeholder={active ? (view.task.status === 'awaiting_confirmation' ? 'Reply to Spidyy…' : 'Steer Spidyy while it works…') : 'Give Spidyy a follow-up instruction…'}
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
        />
        <button className="btn primary" type="submit" disabled={!msg.trim() || sending}>Send</button>
      </form>
      <div className="chat-hint">{active ? 'Messages reach Spidyy at its next step.' : 'Sending continues this task with the same browser, findings and history.'}</div>
    </section>
  );
}

function ConfirmCard({ c, view }: { c: ConfirmationRequest; view: TaskView }) {
  const [note, setNote] = useState('');
  const resolve = (approved: boolean) => act({ type: 'confirm.resolve', confirmationId: c.id, approved, note: note || undefined });
  if (c.kind === 'permission') {
    const wantsDesktop = (c.items || []).some((i) => /desktop/i.test(i));
    const grantFolders = async (write: boolean) => {
      const dirs = await bridge.pickFolders(write ? 'Choose folders Spidyy may read and write' : 'Choose folders Spidyy may read');
      if (dirs.length) act({ type: 'task.grant', taskId: view.task.id, readDirs: dirs, writeDirs: write ? dirs : [] });
    };
    return (
      <div className="confirm-card">
        <div className="h">⚿ {c.title}</div>
        <ul>{(c.items || []).map((i) => <li key={i}>{i}</li>)}</ul>
        <div className="btn-row">
          <button className="btn" onClick={() => grantFolders(false)}>Grant read access…</button>
          <button className="btn" onClick={() => grantFolders(true)}>Grant read + write…</button>
          {wantsDesktop && <button className="btn" onClick={() => act({ type: 'task.grant', taskId: view.task.id, readDirs: [], writeDirs: [], allowDesktop: true })}>Allow desktop control</button>}
          <button className="btn ghost" onClick={() => resolve(false)}>Continue without</button>
        </div>
      </div>
    );
  }
  return (
    <div className="confirm-card">
      <div className="h">{c.kind === 'file_changes' ? '🗂' : '⚠'} {c.title}</div>
      <div className="d">{c.detail}</div>
      {c.items && <ul>{c.items.slice(0, 300).map((i, k) => <li key={k}>{i}</li>)}</ul>}
      <textarea placeholder="Optional note to Spidyy" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="btn-row">
        <button className="btn primary" onClick={() => resolve(true)}>Approve</button>
        <button className="btn danger" onClick={() => resolve(false)}>Reject</button>
      </div>
    </div>
  );
}

type Tab = 'findings' | 'resources' | 'timeline' | 'report' | 'map';

function BottomPanel({ view }: { view: TaskView }) {
  const [tab, setTab] = useState<Tab>('findings');
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => {
    if (view.report && view.task.status === 'completed') setTab('report');
  }, [view.report, view.task.status]);
  const findings = view.evidence.filter((e) => e.kind !== 'passage');
  const passages = view.evidence.filter((e) => e.kind === 'passage').sort((a, b) => b.score - a.score);
  const resources = useMemo(() => [...view.nodes.values()].filter((n) => n.location && n.kind !== 'action').sort((a, b) => (statusRank(a) - statusRank(b)) || b.score - a.score), [view.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const timeline = view.activity.filter((a) => a.kind === 'action' || a.kind === 'verification' || a.kind === 'confirmation' || a.kind === 'status' || a.kind === 'user' || a.kind === 'error');
  const selNode = sel ? view.nodes.get(sel) : null;
  return (
    <section className="panel bottom-panel">
      <div className="tabs">
        <button className={`tab ${tab === 'findings' ? 'active' : ''}`} onClick={() => setTab('findings')}>Findings & evidence<span className="c">{findings.length + passages.length}</span></button>
        <button className={`tab ${tab === 'resources' ? 'active' : ''}`} onClick={() => setTab('resources')}>Resources<span className="c">{resources.length}</span></button>
        <button className={`tab ${tab === 'timeline' ? 'active' : ''}`} onClick={() => setTab('timeline')}>Timeline<span className="c">{timeline.length}</span></button>
        <button className={`tab ${tab === 'report' ? 'active' : ''}`} onClick={() => setTab('report')}>Result{view.report ? '' : ' (pending)'}</button>
        <button className={`tab ${tab === 'map' ? 'active' : ''}`} onClick={() => setTab('map')}>Crawl map<span className="c">{view.nodes.size}</span></button>
        <span style={{ flex: 1 }} />
        {view.task.reportPath && <button className="btn ghost sm" style={{ marginBottom: 5 }} onClick={() => bridge.reveal(view.task.reportPath!)}>Show report file</button>}
      </div>
      <div className="panel-body" style={{ position: 'relative' }}>
        {tab === 'findings' && (
          <div className="evidence-list">
            {findings.length + passages.length === 0 && <div className="empty">Extracted findings and passages will accumulate here, each linked to its source.</div>}
            {[...findings].reverse().map((e) => (
              <div key={e.id} className={`ev ${e.kind} ${e.kind === 'verification' ? (e.score > 0 ? 'pass' : 'fail') : ''}`} onClick={() => setSel(e.nodeId)}>
                <div style={{ whiteSpace: 'pre-wrap' }}>{e.kind === 'finding' ? '◆ ' : ''}{e.text}</div>
                <div className="src">{e.kind} · {e.source}</div>
              </div>
            ))}
            {passages.slice(0, 120).map((e) => (
              <div key={e.id} className="ev" onClick={() => setSel(e.nodeId)}>
                <div>{e.text.slice(0, 600)}</div>
                <div className="src">passage · relevance {e.score.toFixed(2)} · {e.source}</div>
              </div>
            ))}
          </div>
        )}
        {tab === 'resources' && (
          <table className="grid">
            <thead><tr><th>Status</th><th>Resource</th><th>Location</th><th>Score</th><th>Depth</th><th>Found via</th><th>Reason</th></tr></thead>
            <tbody>
              {resources.slice(0, 600).map((n) => (
                <tr key={n.id} onClick={() => setSel(n.id)}>
                  <td><span className="st"><span className="dot" style={{ background: colorOf(n) }} />{n.status}</span></td>
                  <td>{n.label}</td>
                  <td className="mono">{/^https?:/.test(n.location || '') ? host(n.location) : n.location}</td>
                  <td className="mono">{n.score.toFixed(2)}</td>
                  <td className="mono">{n.depth}</td>
                  <td>{n.discoverySource}</td>
                  <td>{n.error || n.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === 'timeline' && (
          <table className="grid">
            <thead><tr><th>Time</th><th>Type</th><th>Event</th><th>Detail</th></tr></thead>
            <tbody>
              {timeline.map((a) => (
                <tr key={a.id}><td className="mono">{clock(a.at)}</td><td>{a.kind}</td><td>{a.title}</td><td>{a.detail}</td></tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === 'map' && <MapTab view={view} />}
        {tab === 'report' && (view.report ? <Markdown text={view.report} /> : <div className="empty">The verified result appears here when Spidyy finishes.</div>)}
        {selNode && <NodeDrawer node={selNode} view={view} onClose={() => setSel(null)} onSelect={setSel} />}
      </div>
    </section>
  );
}

function statusRank(n: GraphNode) {
  return ({ exploring: 0, explored: 1, queued: 2, failed: 3, blocked: 4, discovered: 5, skipped: 6 } as Record<string, number>)[n.status || 'discovered'] ?? 7;
}
