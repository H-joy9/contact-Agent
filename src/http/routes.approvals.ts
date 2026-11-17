import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { GatewayError } from "../core/errors.js";
import { ROUTES } from "./routes.js";

const resolveSchema = z.object({
  decision: z.string().min(1),
});

export function registerApprovalRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.approvals, async (request) => {
    const { id } = request.params as { id: string };
    if (!ctx.manager.getMeta(id)) {
      throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${id}`);
    }
    return { approvals: ctx.approval.listPending(id) };
  });

  app.post(ROUTES.approval, async (request, reply) => {
    const { id, aid } = request.params as { id: string; aid: string };
    const body = resolveSchema.parse(request.body ?? {});
    const pending = ctx.approval.listPending(id).find((a) => a.id === aid);
    if (!pending) {
      throw new GatewayError("APPROVAL_NOT_FOUND", `unknown approval: ${aid}`);
    }
    ctx.approval.resolve(aid, body.decision === "cancelled" ? null : body.decision);
    reply.status(204);
    return null;
  });
}
