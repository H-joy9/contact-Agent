import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { GatewayEvent } from "../core/types.js";

export class TranscriptStore {
  private readonly file: string;

  constructor(private readonly sessionDir: string) {
    mkdirSync(sessionDir, { recursive: true });
    this.file = path.join(sessionDir, "transcript.jsonl");
  }

  append(event: GatewayEvent): void {
    appendFileSync(this.file, `${JSON.stringify(event)}\n`, "utf8");
  }

  read(afterSeq = 0, limit = 1000): GatewayEvent[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, "utf8").split(/\r?\n/);
    const events: GatewayEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as GatewayEvent;
        if (typeof event.seq === "number" && event.seq > afterSeq) events.push(event);
      } catch {
        /* skip malformed line */
      }
      if (events.length >= limit) break;
    }
    return events;
  }

  clear(): void {
    if (existsSync(this.file)) {
      appendFileSync(this.file, "", "utf8");
    }
  }
}
