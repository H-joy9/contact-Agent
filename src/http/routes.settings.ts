import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { ROUTES } from "./routes.js";

const patchSchema = z.object({
  defaultApproval: z.enum(["ask", "allow_once", "deny"]).optional(),
});

/**
 * Gateway runtime settings. Currently just the default approval policy —
 * the knob unattended (OpenAI-compatible / A2A) callers rely on when they
 * cannot answer a permission request mid-turn.
 */
export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.settings, async () => ({ settings: ctx.settings.get() }));

  app.patch(ROUTES.settings, async (request) => {
    const patch = patchSchema.parse(request.body ?? {});
    return { settings: ctx.settings.update(patch) };
  });
}