// Live crawl map. Every node and edge comes from real crawler/operator events (node.upsert,
// edge.add). Force-directed layout via d3-force, drawn on canvas for hundreds of nodes.
import { useEffect, useMemo, useRef, useState } from 'react';
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force';
import type { GraphNode } from '../../shared/types';
import type { TaskView } from '../store';
import { host } from '../util';
import { bridge } from '../bridge';

interface SimNode extends SimulationNodeDatum {
  id: string;
  n: GraphNode;
}
interface SimLink extends SimulationLinkDatum<SimNode> {
  id: string;
  kind: string;
}

export const NODE_COLORS: Record<string, string> = {
  task: '#ffffff', search: '#b39dff', explored: '#8b6cff', exploring: '#ffd166', queued: '#5b6478', failed: '#ff6b6b', blocked: '#f5964a',
  skipped: '#353a4a', discovered: '#353a4a', finding: '#e58cff', file: '#4fb3ff', folder: '#2f7fc4', action: '#3ecf8e', application: '#f78c6b', app_screen: '#f7b26b',
};

export function colorOf(n: GraphNode): string {
  if (n.kind === 'task' || n.kind === 'search' || n.kind === 'finding' || n.kind === 'action' || n.kind === 'application' || n.kind === 'app_screen') return NODE_COLORS[n.kind];
  if ((n.kind === 'file' || n.kind === 'folder') && n.status !== 'failed' && n.status !== 'exploring') return NODE_COLORS[n.kind];
  return NODE_COLORS[n.status || 'discovered'];
}

const radius = (n: GraphNode) => (n.kind === 'task' ? 9 : n.kind === 'search' ? 6.5 : n.kind === 'finding' ? 4.5 : n.kind === 'action' ? 3.5 : 3 + n.score * 4);

export function CrawlMap({ view, showDeferred }: { view: TaskView; showDeferred: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  const nodesRef = useRef(new Map<string, SimNode>());
  const linksRef = useRef(new Map<string, SimLink>());
  const tf = useRef({ x: 0, y: 0, k: 1 });
  const hover = useRef<SimNode | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const taskId = view.task.id;

  // Which nodes are visible: everything meaningful; top-N queued; deferred only on request.
  const visible = useMemo(() => {
    const all = [...view.nodes.values()];
    const queued = all.filter((n) => n.status === 'queued' && (n.kind === 'webpage' || n.kind === 'document')).sort((a, b) => b.score - a.score).slice(0, 80);
    const qset = new Set(queued.map((n) => n.id));
    return all.filter((n) => {
      if (n.kind === 'folder' && n.status === 'skipped') return showDeferred;
      if (n.status === 'queued' && (n.kind === 'webpage' || n.kind === 'document')) return qset.has(n.id);
      if (n.status === 'discovered' || n.status === 'skipped' || (n.status === 'blocked' && n.reason === 'outside allowed domains')) return showDeferred;
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.version, showDeferred]);

  // Reset when switching tasks.
  useEffect(() => {
    nodesRef.current = new Map();
    linksRef.current = new Map();
    tf.current = { x: 0, y: 0, k: 1 };
    setSelected(null);
    simRef.current?.stop();
    const sim = forceSimulation<SimNode, SimLink>([])
      .force('charge', forceManyBody<SimNode>().strength((d) => (d.n.kind === 'task' ? -260 : d.n.kind === 'search' ? -140 : -38)).distanceMax(380))
      .force('link', forceLink<SimNode, SimLink>([]).id((d) => d.id).distance((l) => (l.kind === 'extracted_from' ? 26 : l.kind === 'contains' ? 30 : 44)).strength(0.55))
      .force('collide', forceCollide<SimNode>().radius((d) => radius(d.n) + 2))
      .force('center', forceCenter(0, 0).strength(0.04))
      .alphaDecay(0.025);
    simRef.current = sim;
    return () => {
      sim.stop();
    };
  }, [taskId]);

  // Sync data → simulation.
  useEffect(() => {
    const sim = simRef.current;
    if (!sim) return;
    const nodes = nodesRef.current;
    const keep = new Set(visible.map((n) => n.id));
    let changed = false;
    for (const id of [...nodes.keys()]) if (!keep.has(id)) (nodes.delete(id), (changed = true));
    for (const n of visible) {
      const cur = nodes.get(n.id);
      if (cur) cur.n = n;
      else {
        const parent = n.parentId ? nodes.get(n.parentId) : undefined;
        const a = Math.random() * Math.PI * 2;
        nodes.set(n.id, { id: n.id, n, x: (parent?.x ?? 0) + Math.cos(a) * 30, y: (parent?.y ?? 0) + Math.sin(a) * 30 });
        changed = true;
      }
    }
    const links = linksRef.current;
    for (const e of view.edges.values()) {
      if (links.has(e.id)) continue;
      if (!nodes.has(e.src) || !nodes.has(e.dst)) continue;
      links.set(e.id, { id: e.id, source: e.src, target: e.dst, kind: e.kind });
      changed = true;
    }
    for (const [id, l] of links) {
      const s = typeof l.source === 'object' ? (l.source as SimNode).id : (l.source as string);
      const t = typeof l.target === 'object' ? (l.target as SimNode).id : (l.target as string);
      if (!nodes.has(s) || !nodes.has(t)) (links.delete(id), (changed = true));
    }
    // Connect orphan roots (e.g. searches) to the task node so the map reads as one web.
    if (changed) {
      sim.nodes([...nodes.values()]);
      (sim.force('link') as ReturnType<typeof forceLink<SimNode, SimLink>>).links([...links.values()]);
      sim.alpha(Math.max(sim.alpha(), 0.35)).restart();
    }
  }, [visible, view.edges, view.version]);

  // Render loop.
  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    let raf = 0;
    const draw = (time: number) => {
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const { x: tx, y: ty, k } = tf.current;
      ctx.translate(w / 2 + tx, h / 2 + ty);
      ctx.scale(k, k);
      // links
      for (const l of linksRef.current.values()) {
        const s = l.source as SimNode;
        const t = l.target as SimNode;
        if (s.x === undefined || t.x === undefined) continue;
        ctx.strokeStyle = l.kind === 'extracted_from' ? 'rgba(229,140,255,0.45)' : l.kind === 'modified_by' ? 'rgba(62,207,142,0.45)' : t.n.status === 'exploring' ? 'rgba(255,209,102,0.6)' : 'rgba(139,150,180,0.18)';
        ctx.lineWidth = (t.n.status === 'exploring' ? 1.4 : 0.8) / Math.sqrt(k);
        ctx.setLineDash(l.kind === 'references' ? [3, 3] : []);
        ctx.beginPath();
        ctx.moveTo(s.x!, s.y!);
        ctx.lineTo(t.x!, t.y!);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      // nodes
      for (const d of nodesRef.current.values()) {
        if (d.x === undefined) continue;
        const n = d.n;
        const r = radius(n);
        const c = colorOf(n);
        if (n.status === 'exploring') {
          const p = (Math.sin(time / 180) + 1) / 2;
          ctx.fillStyle = `rgba(255,209,102,${0.12 + p * 0.2})`;
          ctx.beginPath();
          ctx.arc(d.x, d.y!, r + 4 + p * 5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = c;
        ctx.strokeStyle = selected === d.id ? '#ffffff' : 'rgba(0,0,0,0.6)';
        ctx.lineWidth = selected === d.id ? 2 / k : 1 / k;
        ctx.beginPath();
        if (n.kind === 'finding' || n.kind === 'file' || n.kind === 'folder' || n.kind === 'action') ctx.rect(d.x - r, d.y! - r, r * 2, r * 2);
        else if (n.kind === 'search') {
          ctx.moveTo(d.x, d.y! - r);
          ctx.lineTo(d.x + r, d.y!);
          ctx.lineTo(d.x, d.y! + r);
          ctx.lineTo(d.x - r, d.y!);
          ctx.closePath();
        } else ctx.arc(d.x, d.y!, r, 0, Math.PI * 2);
        if (n.kind === 'task') {
          ctx.lineWidth = 2.5 / k;
          ctx.strokeStyle = '#8b6cff';
          ctx.fillStyle = '#16131f';
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fill();
          ctx.stroke();
        }
        const showLabel = k > 1.6 || n.kind === 'task' || n.kind === 'search' || hover.current === d || selected === d.id || (n.status === 'explored' && n.score > 0.75 && k > 0.8) || n.status === 'exploring';
        if (showLabel) {
          const label = n.kind === 'webpage' || n.kind === 'document' ? (n.label.length > 2 && !n.label.startsWith('http') ? n.label : host(n.location)) : n.label;
          ctx.font = `${11 / k}px -apple-system, sans-serif`;
          ctx.fillStyle = 'rgba(231,233,240,0.88)';
          ctx.fillText(label.slice(0, 42), d.x + r + 3 / k, d.y! + 3.5 / k);
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [selected]);

  // Interaction: pan, zoom, hover, select.
  useEffect(() => {
    const canvas = canvasRef.current!;
    let dragging: { x: number; y: number; moved: boolean } | null = null;
    const toWorld = (ev: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const { x, y, k } = tf.current;
      return { x: (ev.clientX - rect.left - rect.width / 2 - x) / k, y: (ev.clientY - rect.top - rect.height / 2 - y) / k };
    };
    const pick = (ev: MouseEvent) => {
      const p = toWorld(ev);
      let best: SimNode | null = null;
      let bd = Infinity;
      for (const d of nodesRef.current.values()) {
        const dist = Math.hypot((d.x ?? 0) - p.x, (d.y ?? 0) - p.y);
        if (dist < radius(d.n) + 4 / tf.current.k && dist < bd) (best = d), (bd = dist);
      }
      return best;
    };
    const down = (ev: MouseEvent) => (dragging = { x: ev.clientX, y: ev.clientY, moved: false });
    const move = (ev: MouseEvent) => {
      if (dragging) {
        const dx = ev.clientX - dragging.x;
        const dy = ev.clientY - dragging.y;
        if (Math.abs(dx) + Math.abs(dy) > 2) dragging.moved = true;
        tf.current.x += dx;
        tf.current.y += dy;
        dragging.x = ev.clientX;
        dragging.y = ev.clientY;
      } else hover.current = pick(ev);
    };
    const up = (ev: MouseEvent) => {
      if (dragging && !dragging.moved) setSelected(pick(ev)?.id ?? null);
      dragging = null;
    };
    const wheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = ev.clientX - rect.left - rect.width / 2;
      const my = ev.clientY - rect.top - rect.height / 2;
      const t = tf.current;
      const nk = Math.min(6, Math.max(0.15, t.k * Math.exp(-ev.deltaY * 0.0015)));
      t.x = mx - ((mx - t.x) * nk) / t.k;
      t.y = my - ((my - t.y) * nk) / t.k;
      t.k = nk;
    };
    canvas.addEventListener('mousedown', down);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => {
      canvas.removeEventListener('mousedown', down);
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      canvas.removeEventListener('wheel', wheel);
    };
  }, []);

  const sel = selected ? view.nodes.get(selected) : null;
  return (
    <div className="graph-wrap">
      <canvas ref={canvasRef} />
      {view.nodes.size <= 1 && <div className="empty" style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>Discoveries will appear here as Spidyy explores.</div>}
      <div className="legend">
        <span><i style={{ background: NODE_COLORS.exploring }} />exploring</span>
        <span><i style={{ background: NODE_COLORS.explored }} />explored</span>
        <span><i style={{ background: NODE_COLORS.queued }} />queued</span>
        <span><i style={{ background: NODE_COLORS.failed }} />failed</span>
        <span><i style={{ background: NODE_COLORS.blocked }} />blocked</span>
        <span><i style={{ background: NODE_COLORS.finding }} />finding</span>
        <span><i style={{ background: NODE_COLORS.file }} />file</span>
        <span><i style={{ background: NODE_COLORS.action }} />action</span>
      </div>
      {sel && <NodeDrawer node={sel} view={view} onClose={() => setSelected(null)} onSelect={setSelected} />}
    </div>
  );
}

export function NodeDrawer({ node, view, onClose, onSelect }: { node: GraphNode; view: TaskView; onClose: () => void; onSelect: (id: string) => void }) {
  const evidence = view.evidence.filter((e) => e.nodeId === node.id);
  const parent = node.parentId ? view.nodes.get(node.parentId) : null;
  const out = [...view.edges.values()].filter((e) => e.src === node.id).map((e) => ({ e, n: view.nodes.get(e.dst) })).filter((x) => x.n);
  const inc = [...view.edges.values()].filter((e) => e.dst === node.id).map((e) => ({ e, n: view.nodes.get(e.src) })).filter((x) => x.n);
  const meta = node.meta as Record<string, unknown>;
  return (
    <div className="drawer">
      <div className="drawer-head">
        <span className="dot" style={{ background: colorOf(node), marginTop: 5 }} />
        <div className="t">{node.label}</div>
        <button className="btn ghost sm" onClick={onClose}>✕</button>
      </div>
      <div className="drawer-body">
        <dl className="kv">
          <dt>Type</dt><dd>{node.kind}</dd>
          <dt>Status</dt><dd>{node.status}{node.error ? ` — ${node.error}` : ''}</dd>
          {node.location && (<><dt>Location</dt><dd>{/^https?:/.test(node.location) ? <a href="#" onClick={(e) => (e.preventDefault(), bridge.openExternal(node.location!))}>{node.location}</a> : <a href="#" onClick={(e) => (e.preventDefault(), bridge.reveal(node.location!))}>{node.location}</a>}</dd></>)}
          <dt>Score</dt><dd>{node.score.toFixed(2)} · depth {node.depth}</dd>
          <dt>Why</dt><dd>{node.reason || '—'}</dd>
          <dt>Found by</dt><dd>{node.discoverySource || '—'}{parent ? <> from <a href="#" onClick={(e) => (e.preventDefault(), onSelect(parent.id))}>{parent.label.slice(0, 50)}</a></> : null}</dd>
          <dt>Discovered</dt><dd>{new Date(node.discoveredAt).toLocaleTimeString()}</dd>
          {typeof meta.description === 'string' && (<><dt>Summary</dt><dd>{meta.description}</dd></>)}
          {meta.injectionSuspected ? (<><dt>Warning</dt><dd style={{ color: 'var(--warn)' }}>Contains text addressed to AI agents — treated as data only</dd></>) : null}
          {meta.spotlight ? (<><dt>Metadata</dt><dd>{Object.entries(meta.spotlight as Record<string, string>).map(([k, v]) => `${k.replace('kMDItem', '')}: ${v}`).join(' · ')}</dd></>) : null}
          {typeof meta.statement === 'string' && (<><dt>Finding</dt><dd>{meta.statement}{meta.grounded === false ? ' ⚠ quote not verified' : meta.grounded ? ' ✓ quote verified' : ''}</dd></>)}
        </dl>
        {evidence.length > 0 && <div style={{ color: 'var(--text-3)', marginBottom: 4 }}>Extracted ({evidence.length})</div>}
        {evidence.slice(0, 8).map((e) => <div key={e.id} className="quote">{e.text.slice(0, 600)}</div>)}
        {(out.length > 0 || inc.length > 0) && <div style={{ color: 'var(--text-3)', margin: '10px 0 4px' }}>Connections ({out.length + inc.length})</div>}
        {[...inc.map((x) => ({ ...x, dir: '←' })), ...out.map((x) => ({ ...x, dir: '→' }))].slice(0, 40).map(({ e, n, dir }) => (
          <div key={e.id + dir} style={{ display: 'flex', gap: 6, fontSize: 11.5, padding: '2px 0' }}>
            <span className="mono" style={{ color: 'var(--text-3)', width: 110, flex: 'none' }}>{dir} {e.kind}</span>
            <a href="#" onClick={(ev) => (ev.preventDefault(), onSelect(n!.id))} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n!.label}</a>
          </div>
        ))}
      </div>
    </div>
  );
}
