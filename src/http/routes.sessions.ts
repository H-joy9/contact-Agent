import type { FastifyInstance } from "fastify";
import type { AppContext } from "../app.js";
import { GatewayError } from "../core/errors.js";
import { ROUTES } from "./routes.js";

/**
 * Session control plane: inspect, interrupt, configure, delete.
 * Conversation itself lives in POST /v1/messages.
 */

function toDto(meta: Record<string, unknown> & { id: string }): Record<string, unknown> {
  return { sessionId: meta.id, ...meta };
}

export function registerSessionRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.sessions, async () => ({
    sessions: ctx.manager.list().map((meta) => ({
      ...meta,
      live: ctx.manager.isLive(meta.id),
    })),
  }));

  app.get(ROUTES.session, async (request) => {
    const { id } = request.params as { id: string };
    const meta = ctx.manager.getMeta(id);
    if (!meta) throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${id}`);
    const status = ctx.manager.statusOf(id);
    return toDto({ ...meta, ...(status ?? {}) });
  });

  app.post(ROUTES.interrupt, async (request, reply) => {
    const { id } = request.params as { id: string };
    await ctx.manager.interrupt(id);
    reply.status(202);
    return { ok: true };
  });

  app.delete(ROUTES.session, async (request, reply) => {
    const { id } = request.params as { id: string };
    await ctx.manager.close(id);
    reply.status(204);
    return null;
  });
}
