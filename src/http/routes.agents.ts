import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { probeAgent } from "../core/acp-host.js";
import { GatewayError } from "../core/errors.js";
import { resolveLaunch } from "../agents/launcher.js";
import { nowIso } from "../util/time.js";
import { ROUTES, invocationFor, snippetsFor } from "./routes.js";

const querySchema = z.object({
  refresh: z.enum(["true", "false"]).optional(),
  deep: z.enum(["true", "false"]).optional(),
});

export function registerAgentRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.agents, async (request) => {
    const query = querySchema.parse(request.query ?? {});
    let agents = ctx.discover();

    if (query.deep === "true") {
      if (!ctx.config.allowProbe) {
        throw new GatewayError("FORBIDDEN", "deep probe is disabled", {
          hint: "set AGENT_GATEWAY_ALLOW_PROBE=true",
        });
      }
      agents = await Promise.all(
        agents.map(async (agent) => {
          if (agent.state !== "ready" || !agent.entry) return agent;
          try {
            const launch = await resolveLaunch(agent.entry, process.cwd(), {
              dataRoot: ctx.config.dataDir,
            });
            const result = await probeAgent(launch, ctx.config.startTimeoutMs);
            return {
              ...agent,
              state: result.ok ? ("ready" as const) : ("unknown" as const),
              capabilities: result.capabilities
                ? { ...agent.capabilities, ...(result.capabilities as object) }
                : agent.capabilities,
              lastError: result.ok
                ? null
                : { code: "AGENT_ERROR", message: result.error ?? "probe failed", at: nowIso() },
            };
          } catch (err) {
            return {
              ...agent,
              state: "unknown" as const,
              lastError: { code: "AGENT_ERROR", message: (err as Error).message, at: nowIso() },
            };
          }
        }),
      );
    }

    return { agents };
  });

  app.get(ROUTES.agent, async (request) => {
    const { id } = request.params as { id: string };
    const agent = ctx.discover().find((a) => a.id === id);
    if (!agent) throw new GatewayError("AGENT_NOT_FOUND", `unknown agent: ${id}`);

    const host = request.headers.host ?? "127.0.0.1:8787";
    const base = `http://${host}`;
    const launch = agent.entry?.launch;
    const launchPreview = launch
      ? [
          launch.kind === "npx"
            ? `npx -y ${launch.package}${launch.version ? `@${launch.version}` : ""}`
            : (launch.bin ?? launch.package ?? ""),
          ...(launch.args ?? []),
        ]
          .filter(Boolean)
          .join(" ")
          .replaceAll("${ROOT}", process.cwd())
      : null;

    return {
      ...agent,
      launchPreview,
      invocation: invocationFor(id),
      snippets: snippetsFor(id, base),
    };
  });
}
