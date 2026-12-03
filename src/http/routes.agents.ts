import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { probeAgent } from "../core/acp-host.js";
import { GatewayError } from "../core/errors.js";
import { markProbedOk } from "../agents/discovery.js";
import { resolveLaunch } from "../agents/launcher.js";
import { normalizeUserPath, resolveUserOverride } from "../agents/resolve-command.js";
import { getInstallJob, resolveInstallSpec, startInstall } from "../agents/installer.js";
import { nowIso } from "../util/time.js";
import { ROUTES, invocationFor, snippetsFor } from "./routes.js";

const querySchema = z.object({
  refresh: z.enum(["true", "false"]).optional(),
  deep: z.enum(["true", "false"]).optional(),
});

/** Runtime search roots / path overrides, shared by discovery and launching. */
function commandOverrides(ctx: AppContext): { pathOverrides: Record<string, string> } {
  return { pathOverrides: ctx.settings.get().agentPathOverrides };
}

export function registerAgentRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(ROUTES.agents, async (request) => {
    const query = querySchema.parse(request.query ?? {});
    // refresh=true bypasses the discovery cache (the UI's「重新扫描」button).
    let agents = ctx.discover({ refresh: query.refresh === "true" });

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
              overrides: commandOverrides(ctx),
            });
            const result = await probeAgent(launch, ctx.config.startTimeoutMs);
            // A deep check is a real ACP handshake, so its configOptions are
            // authoritative: keep the model cache in step without an extra probe.
            if (result.ok) ctx.models.refresh(agent.id, result.configOptions ?? []);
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
      install: agent.entry?.install ?? null,
      invocation: invocationFor(id),
      snippets: snippetsFor(id, base),
    };
  });

  /**
   * Pins an agent to a specific executable (`path: null` clears it).
   *
   * This is the escape hatch for agents installed somewhere discovery does not
   * look. The value lands in settings, so it survives restarts and applies to
   * launching as well as discovery.
   *
   * By default the path is verified with a real ACP handshake before it is
   * saved: a file that exists but cannot speak ACP is a configuration error,
   * and storing it would leave the agent looking configured but broken.
   * `verify: false` skips the probe (scripted/offline setups).
   */
  app.put(ROUTES.agentPath, async (request) => {
    const { id } = request.params as { id: string };
    const entry = ctx.catalog.find((agent) => agent.id === id);
    if (!entry) throw new GatewayError("AGENT_NOT_FOUND", `unknown agent: ${id}`);

    const body = z
      .object({ path: z.string().min(1).nullable(), verify: z.boolean().optional() })
      .parse(request.body ?? {}) as { path: string | null; verify?: boolean };

    const next = { ...ctx.settings.get().agentPathOverrides };
    let resolvedPath: string | null = null;
    if (body.path === null) {
      delete next[id];
    } else {
      const candidate = normalizeUserPath(body.path);
      if (!candidate) {
        throw new GatewayError(
          "INVALID_REQUEST",
          "path must be an absolute executable file or a directory containing one",
          { path: body.path },
        );
      }
      // Validate the override itself (no fallback to PATH): saving a path that
      // cannot produce a launch command would leave the agent looking
      // configured but silently resolving to something else.
      const resolved = resolveUserOverride(candidate, entry, {
        ...process.env,
        ...(entry.launch.env ?? {}),
      });
      if (!resolved) {
        throw new GatewayError(
          "INVALID_REQUEST",
          "no executable for this agent was found at that path",
          {
            path: candidate,
            lookedFor: [...new Set([entry.launch.bin, entry.detect[0]].filter(Boolean))],
            hint: "pass the executable itself, or the directory that contains it",
          },
        );
      }
      // A file that resolves is not necessarily the agent: verify it actually
      // completes an ACP handshake before persisting the override.
      if (body.verify !== false) {
        const launch = await resolveLaunch(entry, process.cwd(), {
          dataRoot: ctx.config.dataDir,
          overrides: { pathOverrides: { [id]: candidate } },
        });
        const probe = await probeAgent(launch, ctx.config.startTimeoutMs);
        if (!probe.ok) {
          throw new GatewayError(
            "INVALID_REQUEST",
            `the executable at this path failed the ACP handshake: ${probe.error ?? "no response"}`,
            {
              path: candidate,
              resolvedPath: resolved.command,
              stage: "probe",
              ...(probe.stderrTail?.length ? { stderrTail: probe.stderrTail.slice(-5) } : {}),
              hint: "point at the agent itself (not a wrapper), and make sure it can start",
            },
          );
        }
        markProbedOk(id);
        ctx.models.refresh(id, probe.configOptions ?? []);
      }
      resolvedPath = resolved.command;
      next[id] = candidate;
    }

    const settings = ctx.settings.update({ agentPathOverrides: next });
    ctx.invalidateDiscovery();
    return {
      settings,
      resolvedPath,
      agent: ctx.discover().find((agent) => agent.id === id) ?? null,
    };
  });

  /**
   * Explicitly re-reads an agent's model list.
   *
   * Cache-first: a live session already holds the freshest `configOptions`,
   * so no process is spawned. Only when nothing is live does this start a
   * throwaway ACP session (same cost as one `probeAgent`) and close it.
   */
  app.post(ROUTES.agentModelsRefresh, async (request) => {
    const { id } = request.params as { id: string };
    const entry = ctx.catalog.find((agent) => agent.id === id);
    if (!entry) throw new GatewayError("AGENT_NOT_FOUND", `unknown agent: ${id}`);

    const live = ctx.manager.liveConfigOptionsOf(id);
    if (live) {
      ctx.models.refresh(id, live);
      return { agentId: id, models: ctx.models.modelsOf(id), source: "live" as const };
    }

    const launch = await resolveLaunch(entry, process.cwd(), {
      dataRoot: ctx.config.dataDir,
      overrides: commandOverrides(ctx),
    }).catch((err: Error) => {
      throw new GatewayError("AGENT_NOT_READY", err.message, { agent: id });
    });

    const probe = await probeAgent(launch, ctx.config.startTimeoutMs);
    if (!probe.ok) {
      throw new GatewayError("AGENT_ERROR", probe.error ?? "model probe failed", {
        agent: id,
        ...(probe.stderrTail?.length ? { stderrTail: probe.stderrTail } : {}),
      });
    }
    ctx.models.refresh(id, probe.configOptions ?? []);
    return { agentId: id, models: ctx.models.modelsOf(id), source: "probe" as const };
  });

  // Starts (or joins) the background install job for this agent. The package
  // name comes from the catalog, never from the request.
  app.post("/v1/agents/:id/install", async (request) => {
    const { id } = request.params as { id: string };
    const spec = resolveInstallSpec(id);
    if (!spec) {
      throw new GatewayError("INVALID_REQUEST", `no install recipe for agent: ${id}`);
    }
    if (spec.kind !== "npm") {
      throw new GatewayError("INVALID_REQUEST", `agent ${id} requires manual install`, {
        hint: spec.kind === "command" ? spec.line : spec.url,
      });
    }
    const job = startInstall(id, spec, {
      dataRoot: ctx.config.dataDir,
      // The install probe already performed an ACP handshake; reuse its answer
      // so a freshly upgraded agent's model list is correct immediately.
      onProbe: (agentId, configOptions) => ctx.models.refresh(agentId, configOptions),
    });
    return { job };
  });

  app.get("/v1/agents/:id/install", async (request) => {
    const { id } = request.params as { id: string };
    const job = getInstallJob(id);
    if (!job) {
      throw new GatewayError("AGENT_NOT_FOUND", `no install job for agent: ${id}`);
    }
    return { job };
  });
}
