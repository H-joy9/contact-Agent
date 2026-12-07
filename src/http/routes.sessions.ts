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
  // A live session's config is fresher than the persisted meta (a config
  // change is written through, but older records predate the model field).
  const withModel = <T extends { id: string; model?: string }>(meta: T): T & { model?: string } => ({
    ...meta,
    model: ctx.manager.modelOf(meta.id) ?? meta.model,
  });

  app.get(ROUTES.sessions, async () => ({
    sessions: ctx.manager.list().map((meta) => ({
      ...withModel(meta),
      live: ctx.manager.isLive(meta.id),
    })),
  }));

  app.get(ROUTES.session, async (request) => {
    const { id } = request.params as { id: string };
    const meta = ctx.manager.getMeta(id);
    if (!meta) throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${id}`);
    const status = ctx.manager.statusOf(id);
    return toDto({
      ...withModel(meta),
      live: ctx.manager.isLive(meta.id),
      ...(status ?? {}),
    });
  });

  app.post(ROUTES.interrupt, async (request, reply) => {
    const { id } = request.params as { id: string };
    await ctx.manager.interrupt(id);
    reply.status(202);
    return { ok: true };
  });

  // Stops this session's agent work but keeps the record (contrast: DELETE
  // removes a non-live record entirely). A shared agent process stays alive.
  app.post(ROUTES.closeSession, async (request, reply) => {
    const { id } = request.params as { id: string };
    await ctx.manager.closeLive(id);
    reply.status(204);
    return null;
  });

  app.delete(ROUTES.session, async (request, reply) => {
    const { id } = request.params as { id: string };
    await ctx.manager.close(id);
    reply.status(204);
    return null;
  });
}
