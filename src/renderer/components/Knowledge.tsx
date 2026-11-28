// Market Knowledge screen: search, entity history, evidence, insights and human feedback over the
// local workspace of the Market Knowledge Base. Everything shown comes from stored observations.
import { useEffect, useState } from 'react';
import { act } from '../store';
import { bridge } from '../bridge';
import { Markdown } from './Markdown';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const k = (action: string, args: Record<string, unknown> = {}) => act({ type: 'knowledge', action: action as 'overview', args }) as Promise<Any>;
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`);
const date = (s: string) => new Date(s).toLocaleDateString();
const val = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-IN') : typeof v === 'string' ? v : JSON.stringify(v));

export function Knowledge() {
  const [overview, setOverview] = useState<Any | null>(null);
  const [tab, setTab] = useState<'entities' | 'insights' | 'report'>('entities');
  const [type, setType] = useState<'product' | 'brand' | 'category'>('product');
  const [entities, setEntities] = useState<Any[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Any[] | null>(null);
  const [insights, setInsights] = useState<Any[]>([]);
  const [report, setReport] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setOverview(await k('overview'));
    setEntities(await k('entities', { type }) as unknown as Any[]);
    setInsights(await k('insights') as unknown as Any[]);
  };
  useEffect(() => {
    refresh().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  const search = async () => setResults(q.trim() ? (await k('search', { q }) as unknown as Any[]) : null);
  const q8 = overview?.quality;
  return (
    <div className="settings">
      <div className="settings-inner" style={{ maxWidth: 1180 }}>
        <div className="card">
          <h2>Market knowledge</h2>
          <p className="help">Everything Spidyy has observed while crawling, kept as history with its source evidence. Facts come only from captured pages; interpretations are labelled separately. Mark observations ✓ or ✗ to teach it.</p>
          <div className="btn-row" style={{ gap: 8 }}>
            {[['Products', overview?.products], ['Brands', overview?.brands], ['Sources', overview?.sources], ['Pages captured', q8?.artifacts], ['Observations', q8?.observations], ['Insights', q8?.insights], ['Evidence attached', pct(q8?.evidenceAttachmentRate)], ['Crawl success', pct(q8?.crawlSuccessRate)]].map(([l, v]) => (
              <span key={String(l)} className="chip"><b style={{ color: 'var(--text)' }}>{v ?? '—'}</b>&nbsp;{l}</span>
            ))}
          </div>
          <form className="btn-row" style={{ marginTop: 12 }} onSubmit={(e) => (e.preventDefault(), search())}>
            <input className="inline-input" style={{ flex: 1, padding: '8px 12px', fontSize: 13 }} placeholder="Search products, brands, complaints, insights…" value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn" type="submit">Search</button>
          </form>
          {results && (
            <div style={{ marginTop: 10 }}>
              {results.length === 0 && <div className="empty">No matches.</div>}
              {results.map((r) => (
                <div key={r.kind + r.id} className="ev" style={{ marginBottom: 6, cursor: r.kind === 'entity' ? 'pointer' : 'default' }} onClick={() => r.kind === 'entity' && (setTab('entities'), setSelected(r.id))}>
                  <b>{r.title}</b> <span className="mono" style={{ color: 'var(--text-3)' }}>{r.kind}</span>
                  <div style={{ color: 'var(--text-2)', fontSize: 12 }}>{r.snippet}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="tabs" style={{ background: 'transparent' }}>
          {(['entities', 'insights', 'report'] as const).map((t) => (
            <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>{t === 'entities' ? 'Brands & products' : t === 'insights' ? `Insights (${insights.length})` : 'Weekly report'}</button>
          ))}
        </div>

        {tab === 'entities' && (
          <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: 16 }}>
            <div className="card" style={{ padding: 10 }}>
              <div className="seg" style={{ marginBottom: 8 }}>
                {(['product', 'brand', 'category'] as const).map((t) => <button key={t} className={type === t ? 'on' : ''} onClick={() => (setType(t), setSelected(null))}>{t === 'category' ? 'categories' : t + 's'}</button>)}
              </div>
              {entities.length === 0 && <div className="empty">Nothing yet. Run a task that crawls product pages, reviews or competitor sites.</div>}
              {entities.map((e) => (
                <button key={e.id} className={`task-item ${selected === e.id ? 'active' : ''}`} onClick={() => setSelected(e.id)}>
                  <div className="t">{e.name}</div>
                  <div className="m">{e.observations} observation(s){e.aliases?.length ? ` · aka ${e.aliases.slice(0, 2).join(', ')}` : ''}</div>
                </button>
              ))}
            </div>
            <div>{selected ? <EntityDetail id={selected} onInsight={() => (refresh(), setTab('insights'))} /> : <div className="card empty">Select a brand or product to see its history and evidence.</div>}</div>
          </div>
        )}

        {tab === 'insights' && (
          <div>
            <div className="btn-row" style={{ marginBottom: 10 }}>
              <button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await k('generateInsight', { kind: 'pain_points' }); await refresh(); } finally { setBusy(false); } }}>Analyse this week's customer complaints</button>
            </div>
            {insights.length === 0 && <div className="card empty">No insights yet. Generate one from a product's price history or from complaints.</div>}
            {insights.map((i) => <InsightCard key={i.id} insight={i} onChange={refresh} />)}
          </div>
        )}

        {tab === 'report' && (
          <div className="card">
            <div className="btn-row"><button className="btn primary" disabled={busy} onClick={async () => { setBusy(true); try { setReport(((await k('weekly')) as Any).markdown); await refresh(); } finally { setBusy(false); } }}>{busy ? 'Building…' : 'Build this week’s report'}</button></div>
            {report ? <Markdown text={report} /> : <p className="help" style={{ marginTop: 10 }}>Compares the last 7 days with the 7 before: price changes, new products, discounts, complaint trends, conflicting evidence, with every line linked to stored observations.</p>}
          </div>
        )}
      </div>
    </div>
  );
}

function EntityDetail({ id, onInsight }: { id: string; onInsight: () => void }) {
  const [h, setH] = useState<Any | null>(null);
  const [obs, setObs] = useState<Any[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const load = async () => {
    setH(await k('history', { entityId: id, attribute: 'price' }));
    setObs(await k('observations', { entityId: id }) as unknown as Any[]);
  };
  useEffect(() => {
    load().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (!h) return null;
  const feedback = async (o: Any, verdict: 'correct' | 'incorrect') => {
    let correction: Record<string, unknown> | null = null;
    if (verdict === 'incorrect') {
      const c = prompt(`What is the correct ${o.attribute === 'pain_point' ? 'complaint label' : 'value'}? (leave empty if it should just be rejected)`, '');
      if (c) correction = o.attribute === 'pain_point' ? { painPoint: c } : { value: isNaN(Number(c)) ? c : Number(c) };
    }
    await k('feedback', { targetType: 'observation', targetId: o.id, verdict, correction });
    await load();
  };
  return (
    <div className="card">
      <h2>{h.entity.name} <span className="mono" style={{ color: 'var(--text-3)', fontSize: 12 }}>{h.entity.entityType}</span></h2>
      <h3 style={{ fontSize: 13, color: 'var(--text-2)' }}>Price history</h3>
      {h.timeline.length === 0 ? <p className="help">No price observations.</p> : (
        <table className="grid" style={{ marginBottom: 10 }}>
          <thead><tr><th>Observed</th><th>Price</th><th>Change</th><th>Source</th><th>Confidence</th><th>Status</th></tr></thead>
          <tbody>
            {h.timeline.map((t: Any) => {
              const d = typeof t.value === 'number' && typeof t.previousValue === 'number' ? t.value - t.previousValue : null;
              return (
                <tr key={t.observationId}>
                  <td>{date(t.observedAt)}</td><td className="mono">₹{val(t.value)}</td>
                  <td style={{ color: d === null ? 'var(--text-3)' : d < 0 ? 'var(--ok)' : d > 0 ? 'var(--err)' : 'var(--text-3)' }}>{d === null ? '—' : `${d < 0 ? '▼' : d > 0 ? '▲' : '='} ${Math.abs(d)}`}</td>
                  <td><a href="#" onClick={(e) => (e.preventDefault(), t.sourceUrl && bridge.openExternal(t.sourceUrl))}>{t.sourceUrl ? new URL(t.sourceUrl).host : '—'}</a></td>
                  <td>{Math.round(t.confidence * 100)}%</td><td>{t.validationStatus}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="btn-row" style={{ marginBottom: 14 }}>
        {h.timeline.length > 0 && <button className="btn" onClick={async () => { try { setErr(null); await k('generateInsight', { kind: 'pricing', entityId: id }); onInsight(); } catch (e) { setErr((e as Error).message); } }}>Generate evidence-backed pricing insight</button>}
        {err && <span style={{ color: 'var(--warn)' }}>{err}</span>}
      </div>
      <h3 style={{ fontSize: 13, color: 'var(--text-2)' }}>All observations ({obs.length})</h3>
      <table className="grid">
        <thead><tr><th>Observed</th><th>Type</th><th>Value</th><th>Evidence</th><th>Status</th><th>Review</th></tr></thead>
        <tbody>
          {obs.map((o) => (
            <tr key={o.id} style={{ opacity: o.validationStatus === 'rejected' || o.validationStatus === 'superseded' ? 0.5 : 1 }}>
              <td>{date(o.observedAt)}</td><td>{o.eventType} · {o.attribute}</td><td title={o.quote ?? ''}>{val(o.newValue)}</td>
              <td><a href="#" onClick={(e) => (e.preventDefault(), o.sourceUrl && bridge.openExternal(o.sourceUrl))}>{o.quote ? `“${String(o.quote).slice(0, 40)}”` : o.sourceUrl ? 'source' : '—'}</a></td>
              <td>{o.validationStatus}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{o.validationStatus === 'unvalidated' && <span className="btn-row" style={{ flexWrap: 'nowrap' }}><button className="btn sm ok" onClick={() => feedback(o, 'correct')}>✓</button><button className="btn sm danger" onClick={() => feedback(o, 'incorrect')}>✗</button></span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function InsightCard({ insight: i, onChange }: { insight: Any; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const Section = ({ label, color, items }: { label: string; color: string; items: string[] }) => (items.length ? (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 11, letterSpacing: 0.6, textTransform: 'uppercase', color }}>{label}</div>
      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{items.map((t, n) => <li key={n}>{t}</li>)}</ul>
    </div>
  ) : null);
  return (
    <div className="card" style={{ marginBottom: 10 }}>
      <div className="btn-row" style={{ justifyContent: 'space-between' }}>
        <b style={{ fontSize: 14 }}>{i.title}</b>
        <span className="btn-row">
          <span className="chip">confidence {Math.round(i.confidenceScore * 100)}%</span>
          <span className="chip">{i.status}</span>
          <span className="chip mono">{i.generator}</span>
        </span>
      </div>
      <div style={{ marginTop: 8 }}>
        <div style={{ fontSize: 11, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--ok)' }}>Observed facts</div>
        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
          {i.observedFacts.map((f: Any, n: number) => <li key={n}>{f.text} <span className="mono" style={{ color: 'var(--text-3)', fontSize: 10.5 }}>[{f.observationIds.length} obs]</span></li>)}
        </ul>
      </div>
      {i.interpretation && <div style={{ marginTop: 8 }}><div style={{ fontSize: 11, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--info)' }}>Interpretation (not a fact)</div><div>{i.interpretation}</div></div>}
      {open && (
        <>
          <Section label="Hypotheses to investigate" color="var(--warn)" items={i.hypotheses} />
          <Section label="Recommendations" color="var(--accent-2)" items={i.recommendations} />
          <Section label="Limitations" color="var(--text-3)" items={i.limitations} />
          <div className="mono" style={{ color: 'var(--text-3)', fontSize: 11, marginTop: 8 }}>{Object.entries(i.confidenceBreakdown).map(([a, b]) => `${a}: ${b}`).join(' · ')}</div>
        </>
      )}
      <div className="btn-row" style={{ marginTop: 10 }}>
        <button className="btn ghost sm" onClick={() => setOpen(!open)}>{open ? 'Less' : 'Hypotheses, recommendations & limitations'}</button>
        {i.status === 'draft' && (
          <>
            <button className="btn sm ok" onClick={async () => (await k('feedback', { targetType: 'insight', targetId: i.id, verdict: 'correct' }), onChange())}>✓ Useful</button>
            <button className="btn sm danger" onClick={async () => (await k('feedback', { targetType: 'insight', targetId: i.id, verdict: 'incorrect' }), onChange())}>✗ Wrong</button>
          </>
        )}
      </div>
    </div>
  );
}
