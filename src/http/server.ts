import { existsSync } from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { registerA2ARoutes } from "../a2a/routes.js";
import type { AppContext } from "../app.js";
import { registerOpenAiRoutes } from "../compat/openai/routes.js";
import { GatewayError, toGatewayError } from "../core/errors.js";
import { registerCatalogRoutes } from "./routes.catalog.js";
import { registerAgentRoutes } from "./routes.agents.js";
import { registerApprovalRoutes } from "./routes.approvals.js";
import { registerConfigRoutes } from "./routes.config.js";
import { registerMessageRoutes } from "./routes.messages.js";
import { registerSessionRoutes } from "./routes.sessions.js";
import { registerSettingsRoutes } from "./routes.settings.js";
import { registerSystemRoutes } from "./routes.system.js";
import { checkRequest } from "./security.js";

function isJsonParseError(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? "";
  return code.startsWith("FST_ERR_CTP_") || code === "FST_ERR_VALIDATION";
}

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 4 * 1024 * 1024,
    disableRequestLogging: true,
  });

  app.addHook("onRequest", async (request: FastifyRequest) => {
    checkRequest(request, ctx.config);
  });

  app.setErrorHandler((err: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ZodError) {
      reply.status(400).send({
        error: {
          code: "INVALID_REQUEST",
          message: "invalid request",
          details: err.flatten(),
        },
      });
      return;
    }

    if (isJsonParseError(err)) {
      reply.status(400).send({
        error: { code: "INVALID_REQUEST", message: (err as Error).message },
      });
      return;
    }

    const gatewayError = toGatewayError(err);
    if (gatewayError.status >= 500) {
      ctx.log.error({ err, url: request.url }, "request failed");
    }
    reply.status(gatewayError.status).send(gatewayError.toJSON());
  });

  registerSystemRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerAgentRoutes(app, ctx);
  registerCatalogRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerMessageRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerConfigRoutes(app, ctx);
  registerOpenAiRoutes(app, ctx);
  registerA2ARoutes(app, ctx, ctx.a2a);

  const webRoot = ctx.config.webRoot ?? path.join(process.cwd(), "web", "dist");
  if (existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: webRoot, prefix: "/" });
  }

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/v1/")) {
      const error = new GatewayError("SESSION_NOT_FOUND", `route not found: ${request.method} ${request.url}`);
      reply.status(error.status).send(error.toJSON());
      return;
    }
    if (existsSync(path.join(webRoot, "index.html"))) {
      reply.sendFile("index.html");
      return;
    }
    reply.status(200).send({
      ok: true,
      name: "contact-agent-gateway",
      hint: "web UI not built. Run `npm run build:web`, or use the /v1 API.",
      health: "/v1/health",
      agents: "/v1/agents",
    });
  });

  return app;
}
