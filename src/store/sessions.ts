import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { GatewayEvent, SessionMeta } from "../core/types.js";
import { TranscriptStore } from "./transcript.js";

function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

export class SessionStore {
  private readonly indexFile: string;
  private readonly sessionsDir: string;
  private metas = new Map<string, SessionMeta>();

  constructor(private readonly dataRoot: string) {
    this.indexFile = path.join(dataRoot, "sessions.json");
    this.sessionsDir = path.join(dataRoot, "sessions");
    mkdirSync(this.sessionsDir, { recursive: true });
    this.load();
  }

  private load(): void {
    if (!existsSync(this.indexFile)) return;
    try {
      const list = JSON.parse(readFileSync(this.indexFile, "utf8")) as SessionMeta[];
      for (const meta of list) this.metas.set(meta.id, meta);
    } catch {
      /* a corrupt index must not prevent startup */
    }
  }

  private flush(): void {
    writeAtomic(this.indexFile, JSON.stringify([...this.metas.values()], null, 2));
  }

  private dir(id: string): string {
    return path.join(this.sessionsDir, id);
  }

  create(meta: SessionMeta): void {
    this.metas.set(meta.id, { ...meta });
    mkdirSync(this.dir(meta.id), { recursive: true });
    writeAtomic(path.join(this.dir(meta.id), "meta.json"), JSON.stringify(meta, null, 2));
    this.flush();
  }

  get(id: string): SessionMeta | null {
    return this.metas.get(id) ?? null;
  }

  list(): SessionMeta[] {
    return [...this.metas.values()].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }

  patch(id: string, patch: Partial<SessionMeta>): void {
    const current = this.metas.get(id);
    if (!current) return;
    const next = { ...current, ...patch };
    this.metas.set(id, next);
    writeAtomic(path.join(this.dir(id), "meta.json"), JSON.stringify(next, null, 2));
    this.flush();
  }

  append(id: string, event: GatewayEvent): void {
    new TranscriptStore(this.dir(id)).append(event);
  }

  transcript(id: string, afterSeq = 0, limit = 1000, tail = false): GatewayEvent[] {
    return new TranscriptStore(this.dir(id)).read(afterSeq, limit, tail);
  }

  lastTurn(id: string): { events: GatewayEvent[]; turnCount: number } {
    return new TranscriptStore(this.dir(id)).lastTurn();
  }

  /**
   * Session-tail probe for SSE subscribers: the highest persisted seq, read
   * from the end of the transcript without parsing the whole file.
   */
  tailSeq(id: string): number {
    const events = this.transcript(id, 0, 1, true);
    return events.length > 0 ? (events[events.length - 1]!.seq ?? 0) : 0;
  }

  /**
   * Highest persisted seq for a session (0 when unknown/empty).
   *
   * Reads only the tail of the transcript — enough to restore the EventBus
   * counter after a gateway restart, so new events never reuse a seq that is
   * already in the JSONL.
   */
  lastSeq(id: string): number {
    const file = path.join(this.dir(id), "transcript.jsonl");
    if (!existsSync(file)) return 0;
    try {
      const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim());
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const event = JSON.parse(lines[index] as string) as GatewayEvent;
          if (typeof event.seq === "number") return event.seq;
        } catch {
          /* skip a malformed tail line and keep scanning backwards */
        }
      }
    } catch {
      /* unreadable transcript starts the counter at 0 */
    }
    return 0;
  }

  /** Restart-time recovery: re-seed the EventBus counters from transcripts. */
  restoreSeqs(into: { restoreSeq: (sessionId: string, seq: number) => void }): number {
    let restored = 0;
    for (const id of this.metas.keys()) {
      const seq = this.lastSeq(id);
      if (seq > 0) {
        into.restoreSeq(id, seq);
        restored++;
      }
    }
    return restored;
  }

  delete(id: string): void {
    this.metas.delete(id);
    rmSync(this.dir(id), { recursive: true, force: true });
    this.flush();
  }
}
