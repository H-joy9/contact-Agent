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

  transcript(id: string, afterSeq = 0, limit = 1000): GatewayEvent[] {
    return new TranscriptStore(this.dir(id)).read(afterSeq, limit);
  }

  delete(id: string): void {
    this.metas.delete(id);
    rmSync(this.dir(id), { recursive: true, force: true });
    this.flush();
  }
}
