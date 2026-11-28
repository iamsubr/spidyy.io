// Knowledge graph + evidence system. Persists every node/edge/evidence item and publishes the
// corresponding event so the UI's crawl map is driven exclusively by real discovery events.
import type { Activity, ActivityKind, EdgeKind, Evidence, GraphEdge, GraphNode, NodeKind } from '../../shared/types';
import type { Store } from '../storage/db';
import type { EventBus } from '../events/bus';
import { hashId, newId } from '../util/ids';

export class TaskGraph {
  constructor(
    readonly taskId: string,
    private store: Store,
    private bus: EventBus,
  ) {}

  nodeIdFor(kind: NodeKind, location: string): string {
    return hashId('n', this.taskId, kind === 'folder' || kind === 'file' ? 'fs' : 'loc', location);
  }

  getNode(id: string): GraphNode | null {
    return this.store.getNode(this.taskId, id);
  }

  upsert(node: GraphNode): GraphNode {
    this.store.upsertNode(node);
    this.bus.publish({ type: 'node.upsert', node });
    return node;
  }

  /** Create a node if it does not exist yet. Returns [node, created]. */
  ensure(partial: Omit<GraphNode, 'taskId' | 'discoveredAt' | 'attempts' | 'error' | 'meta'> & { meta?: Record<string, unknown> }): [GraphNode, boolean] {
    const existing = this.getNode(partial.id);
    if (existing) return [existing, false];
    const node: GraphNode = {
      taskId: this.taskId,
      discoveredAt: Date.now(),
      attempts: 0,
      error: null,
      meta: {},
      ...partial,
    } as GraphNode;
    return [this.upsert(node), true];
  }

  patch(id: string, changes: Partial<GraphNode>): GraphNode | null {
    const n = this.getNode(id);
    if (!n) return null;
    const next = { ...n, ...changes, meta: { ...n.meta, ...(changes.meta || {}) } };
    return this.upsert(next);
  }

  link(src: string, dst: string, kind: EdgeKind): void {
    if (src === dst) return;
    const edge: GraphEdge = { id: hashId('e', src, dst, kind), taskId: this.taskId, src, dst, kind };
    if (this.store.addEdge(edge)) this.bus.publish({ type: 'edge.add', edge });
  }

  addEvidence(nodeId: string, kind: Evidence['kind'], text: string, source: string, score = 0): Evidence {
    const ev: Evidence = {
      id: hashId('ev', this.taskId, nodeId, kind, text.slice(0, 200)),
      taskId: this.taskId,
      nodeId,
      kind,
      text,
      source,
      score,
      createdAt: Date.now(),
    };
    this.store.addEvidence(ev);
    this.bus.publish({ type: 'evidence.add', evidence: ev });
    return ev;
  }

  /** Records an action node (browser click, file move, …) so the graph shows what was done and where. */
  recordAction(label: string, targetNodeId: string | null, meta: Record<string, unknown> = {}): GraphNode {
    const node = this.upsert({
      id: newId('act'),
      taskId: this.taskId,
      kind: 'action',
      label,
      location: null,
      status: 'explored',
      depth: 0,
      score: 0,
      parentId: targetNodeId,
      discoveredAt: Date.now(),
      discoverySource: 'operator',
      attempts: 0,
      error: null,
      reason: null,
      meta,
    });
    if (targetNodeId) this.link(node.id, targetNodeId, 'modified_by');
    return node;
  }

  nodes(): GraphNode[] {
    return this.store.listNodes(this.taskId);
  }
  edges(): GraphEdge[] {
    return this.store.listEdges(this.taskId);
  }
  evidence(): Evidence[] {
    return this.store.listEvidence(this.taskId);
  }

  activity(kind: ActivityKind, title: string, detail?: string, data?: Record<string, unknown>): Activity {
    const a: Activity = { id: newId('a'), taskId: this.taskId, kind, title, detail, at: Date.now(), data };
    this.store.addActivity(a);
    this.bus.publish({ type: 'activity', activity: a });
    return a;
  }
}
