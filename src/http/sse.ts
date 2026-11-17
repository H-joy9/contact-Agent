import type { ServerResponse } from "node:http";
import type { GatewayEvent } from "../core/types.js";

export interface SseChannel {
  send: (event: GatewayEvent) => void;
  comment: (text: string) => void;
  close: () => void;
  readonly closed: boolean;
}

export function openSse(res: ServerResponse): SseChannel {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();

  let closed = false;
  const heartbeat = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 15_000);

  return {
    send(event) {
      if (closed) return;
      res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    },
    comment(text) {
      if (!closed) res.write(`: ${text}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      try {
        res.end();
      } catch {
        /* ignore */
      }
    },
    get closed() {
      return closed;
    },
  };
}
