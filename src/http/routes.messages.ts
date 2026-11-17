import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { GatewayError } from "../core/errors.js";
import { ROUTES } from "./routes.js";
import { openSse } from "./sse.js";

const eventsQuery = z.object({
  afterSeq: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

/**
 * Control-plane event feeds.
 *
 * The conversation itself lives in `POST /v1/chat/completions` (OpenAI) and
 * `POST /agents/:id/a2a` (A2A); these endpoints expose the gateway's own event
 * stream for replay, audit and UI rendering.
 */
export function registerMessageRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.events, async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = eventsQuery.parse(request.query ?? {});
    if (!ctx.manager.getMeta(id)) {
      throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${id}`);
    }

    const headerValue = request.headers["last-event-id"];
    const lastEventId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    const afterSeq = query.afterSeq ?? (lastEventId ? Number(lastEventId) : 0);

    reply.hijack();
    const channel = openSse(reply.raw);
    const unsubscribe = ctx.bus.subscribe(id, Number.isFinite(afterSeq) ? afterSeq : 0, (event) => {
      channel.send(event);
    });

    reply.raw.on("close", () => {
      unsubscribe();
      channel.close();
    });
  });

  app.get(ROUTES.transcript, async (request) => {
    const { id } = request.params as { id: string };
    const query = eventsQuery.parse(request.query ?? {});
    if (!ctx.manager.getMeta(id)) {
      throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${id}`);
    }
    const events = ctx.store.transcript(id, query.afterSeq ?? 0, query.limit ?? 200);
    return {
      events,
      nextSeq: events.length > 0 ? events[events.length - 1]!.seq : (query.afterSeq ?? 0),
    };
  });
}
