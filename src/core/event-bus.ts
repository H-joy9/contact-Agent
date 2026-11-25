import { nowIso } from "../util/time.js";
import type { EventType, GatewayEvent } from "./types.js";

export interface EventBusOptions {
  maxEvents?: number;
  maxBytes?: number;
  onEvent?: (sessionId: string, event: GatewayEvent) => void;
}

type Subscriber = (event: GatewayEvent) => void;

export class EventBus {
  private readonly seqs = new Map<string, number>();
  private readonly buffers = new Map<string, GatewayEvent[]>();
  private readonly bytes = new Map<string, number>();
  private readonly subs = new Map<string, Set<Subscriber>>();
  private readonly maxEvents: number;
  private readonly maxBytes: number;

  constructor(private readonly opts: EventBusOptions = {}) {
    this.maxEvents = opts.maxEvents ?? 10_000;
    this.maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  }

  /**
   * Restart-time recovery: lift a session's counter so new events continue
   * after the seqs already persisted in its transcript, never reuse them.
   */
  restoreSeq(sessionId: string, seq: number): void {
    if (seq > (this.seqs.get(sessionId) ?? 0)) this.seqs.set(sessionId, seq);
  }

  emit(
    sessionId: string,
    input: { type: EventType; data?: Record<string, unknown>; turnId?: string },
  ): GatewayEvent {
    const seq = (this.seqs.get(sessionId) ?? 0) + 1;
    this.seqs.set(sessionId, seq);

    const event: GatewayEvent = {
      seq,
      ts: nowIso(),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      type: input.type,
      data: input.data ?? {},
    };

    const buffer = this.buffers.get(sessionId) ?? [];
    buffer.push(event);
    this.buffers.set(sessionId, buffer);

    const size = JSON.stringify(event).length;
    this.bytes.set(sessionId, (this.bytes.get(sessionId) ?? 0) + size);
    this.trim(sessionId);

    this.opts.onEvent?.(sessionId, event);

    for (const sub of this.subs.get(sessionId) ?? []) {
      try {
        sub(event);
      } catch {
        /* a broken subscriber must not break the bus */
      }
    }

    return event;
  }

  lastSeq(sessionId: string): number {
    return this.seqs.get(sessionId) ?? 0;
  }

  history(sessionId: string, afterSeq = 0, limit = 500): GatewayEvent[] {
    const buffer = this.buffers.get(sessionId) ?? [];
    return buffer.filter((e) => e.seq > afterSeq).slice(0, limit);
  }

  subscribe(sessionId: string, afterSeq: number, cb: Subscriber): () => void {
    for (const event of this.history(sessionId, afterSeq, this.maxEvents)) {
      cb(event);
    }
    let set = this.subs.get(sessionId);
    if (!set) {
      set = new Set();
      this.subs.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.subs.delete(sessionId);
    };
  }

  clear(sessionId: string): void {
    this.buffers.delete(sessionId);
    this.bytes.delete(sessionId);
    this.subs.delete(sessionId);
  }

  private trim(sessionId: string): void {
    const buffer = this.buffers.get(sessionId) ?? [];
    let size = this.bytes.get(sessionId) ?? 0;
    while (buffer.length > this.maxEvents || size > this.maxBytes) {
      const dropped = buffer.shift();
      if (!dropped) break;
      size -= JSON.stringify(dropped).length;
    }
    this.bytes.set(sessionId, Math.max(0, size));
  }
}
