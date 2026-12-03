import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { ROUTES } from "./routes.js";

const patchSchema = z.object({
  defaultApproval: z.enum(["ask", "allow_once", "deny"]).optional(),
  /** Extra search roots; invalid entries are dropped by the store. */
  agentDirs: z.array(z.string()).optional(),
  /** agentId → absolute executable path. */
  agentPathOverrides: z.record(z.string(), z.string()).optional(),
});

/**
 * Gateway runtime settings: the default approval policy unattended callers
 * rely on, plus the agent search roots / path overrides that discovery uses.
 */
export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.settings, async () => ({ settings: ctx.settings.get() }));

  app.patch(ROUTES.settings, async (request) => {
    const patch = patchSchema.parse(request.body ?? {});
    const settings = ctx.settings.update(patch);
    // The search roots may have changed; the next /v1/agents must rescan.
    ctx.invalidateDiscovery();
    return { settings };
  });
}