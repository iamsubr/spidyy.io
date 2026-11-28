import { goHome, goKnowledge, goSettings, selectTask, useStore } from '../store';
import { ago, statusText } from '../util';
import { Logo, Wordmark } from './Logo';

export function Sidebar() {
  const tasks = useStore((s) => s.tasks);
  const selected = useStore((s) => s.selectedId);
  const page = useStore((s) => s.page);
  const connected = useStore((s) => s.connected);
  const providers = useStore((s) => s.providers);
  const settings = useStore((s) => s.settings);
  const active = settings?.provider.active ?? 'none';
  const modelReady = active !== 'none' && providers[active as 'anthropic' | 'openai' | 'gemini'];
  return (
    <aside className="sidebar">
      <div className="brand drag">
        <Logo />
        <div>
          <div className="brand-name"><Wordmark /></div>
          <div className="brand-sub">computer operator · crawler</div>
        </div>
      </div>
      <div className="side-actions">
        <button className={`side-btn primary`} onClick={goHome}>＋ New task</button>
        <button className={`side-btn ${page === 'knowledge' ? 'active' : ''}`} onClick={goKnowledge}>📚 Market knowledge</button>
        <button className={`side-btn ${page === 'settings' ? 'active' : ''}`} onClick={goSettings}>⚙ Settings & permissions</button>
      </div>
      <div className="side-section">History</div>
      <div className="task-list">
        {tasks.length === 0 && <div className="empty">No tasks yet</div>}
        {tasks.map((t) => (
          <button key={t.id} className={`task-item ${selected === t.id && page === 'task' ? 'active' : ''}`} onClick={() => selectTask(t.id)}>
            <div className="t">{t.prompt}</div>
            <div className="m">
              <span className={`dot ${t.status}`} />
              {statusText[t.status]} · {ago(t.createdAt)}
            </div>
          </button>
        ))}
      </div>
      <div className="side-foot">
        <span className={`dot ${connected ? 'ok' : 'off'}`} /> {connected ? 'Runtime connected' : 'Disconnected'}
        <span style={{ flex: 1 }} />
        <span title="Active model provider">{modelReady ? (active === 'anthropic' ? settings?.provider.anthropicModel : active === 'gemini' ? settings?.provider.geminiModel : settings?.provider.openaiModel) : 'no model'}</span>
      </div>
    </aside>
  );
}
