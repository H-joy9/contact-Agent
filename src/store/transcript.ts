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

  read(afterSeq = 0, limit = 1000, tail = false): GatewayEvent[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, "utf8").split(/\r?\n/);
    const events: GatewayEvent[] = [];
    if (tail) {
      // Read from the end: a small limit means the LAST events, not the first.
      for (let index = lines.length - 1; index >= 0 && events.length < limit; index -= 1) {
        const line = lines[index] as string;
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as GatewayEvent;
          if (typeof event.seq === "number" && event.seq > afterSeq) events.push(event);
        } catch {
          /* skip malformed line */
        }
      }
      return events.reverse();
    }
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

  /**
   * The last turn's events, delimited by `turn_started` markers (a session
   * without markers returns everything). Also counts total turns, so callers
   * can say "last of N turns".
   *
   * Reads backwards and stops at the second-oldest `turn_started` boundary —
   * cost is proportional to the final turn, not the whole file.
   */
  lastTurn(): { events: GatewayEvent[]; turnCount: number } {
    if (!existsSync(this.file)) return { events: [], turnCount: 0 };
    const lines = readFileSync(this.file, "utf8").split(/\r?\n/);
    const events: GatewayEvent[] = [];
    let turnCount = 0;
    let boundarySeen = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index] as string;
      if (!line.trim()) continue;
      let event: GatewayEvent;
      try {
        event = JSON.parse(line) as GatewayEvent;
      } catch {
        continue;
      }
      if (event.type === "turn_started") {
        turnCount += 1;
        boundarySeen += 1;
        if (boundarySeen === 2) break; // start of the final turn
      }
      events.push(event);
    }
    // The backwards scan pushed in reverse order; restore chronological order
    // AND drop everything before the final turn's own `turn_started` — the
    // break above lands AFTER the boundary marker was pushed, but events
    // collected between the two boundaries belong to the previous turn.
    const chronological = events.reverse();
    const ownStart = chronological.findIndex((e) => e.type === "turn_started");
    return {
      events: ownStart >= 0 ? chronological.slice(ownStart) : chronological,
      turnCount,
    };
  }

  clear(): void {
    if (existsSync(this.file)) {
      appendFileSync(this.file, "", "utf8");
    }
  }
}
