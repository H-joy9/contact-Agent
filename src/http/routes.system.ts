import { existsSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../app.js";
import { ROUTES } from "./routes.js";

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.health, async () => ({
    ok: true,
    version: "0.1.0",
    uptime: Math.round(process.uptime()),
  }));

  app.get(ROUTES.doctor, async () => {
    const agents = ctx.discover();
    const webRoot = ctx.config.webRoot ?? path.join(process.cwd(), "web", "dist");
    return {
      ok: true,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cwd: process.cwd(),
      dataDir: ctx.config.dataDir,
      catalogSize: ctx.catalog.length,
      webRoot,
      webBuilt: existsSync(webRoot),
      agents: {
        total: agents.length,
        ready: agents.filter((a) => a.state === "ready").length,
        notInstalled: agents.filter((a) => a.state === "not_installed").length,
        unsupported: agents.filter((a) => a.state === "unsupported").length,
      },
      security: {
        loopbackOnly: ctx.config.host === "127.0.0.1",
        tokenEnabled: Boolean(ctx.config.token),
      },
      limits: {
        maxConcurrentSessions: ctx.config.maxConcurrentSessions,
        evictIdle: ctx.config.evictIdle,
        liveSessions: ctx.manager.liveIds().length,
        multiplex: ctx.config.multiplex,
        agentProcesses: ctx.manager.processCount,
        maxAgentProcesses: ctx.config.maxAgentProcesses,
      },
    };
  });
}
