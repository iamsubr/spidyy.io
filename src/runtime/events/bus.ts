// Typed in-process event bus. Every execution update flows through here and is fanned out to
// WebSocket clients by the server. Engines never talk to the UI directly.
import { EventEmitter } from 'node:events';
import type { ServerEvent } from '../../shared/protocol';

export class EventBus {
  private emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(100);
  }
  publish(event: ServerEvent): void {
    this.emitter.emit('event', event);
  }
  subscribe(fn: (event: ServerEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }
}
