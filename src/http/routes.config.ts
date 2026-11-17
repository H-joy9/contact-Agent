import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { GatewayError } from "../core/errors.js";
import { ROUTES } from "./routes.js";

const setSchema = z.object({
  configId: z.string().min(1),
  value: z.string().min(1),
  type: z.enum(["boolean"]).optional(),
});

export function registerConfigRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.config, async (request) => {
    const { id } = request.params as { id: string };
    return { configOptions: ctx.manager.getConfigOptions(id) };
  });

  app.post(ROUTES.config, async (request) => {
    const { id } = request.params as { id: string };
    const body = setSchema.parse(request.body ?? {});
    const configOptions = await ctx.manager.setConfigOption(id, body.configId, body.value);
    return { configOptions };
  });
}
