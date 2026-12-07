import path from "node:path";
import { z } from "zod";
import { dataDir } from "./platform/dirs.js";

const ConfigSchema = z.object({
  port: z.coerce.number().int().positive().default(8787),
  host: z.string().default("127.0.0.1"),
  token: z.string().min(1).optional(),
  dataDir: z.string(),
  workspaceRoots: z.array(z.string()).default([]),
  approvalTimeoutMs: z.coerce.number().int().positive().default(600_000),
  /**
   * Gateway-wide approval policy for callers that cannot answer permission
   * requests mid-turn (any OpenAI-compatible client). Requests may still
   * override it per call via `agentApproval`.
   *   ask        — park and wait for an explicit decision (default)
   *   allow_once — auto-approve every permission request
   *   deny       — auto-deny every permission request
   */
  defaultApproval: z.enum(["ask", "allow_once", "deny"]).default("ask"),
  startTimeoutMs: z.coerce.number().int().positive().default(20_000),
  maxConcurrentSessions: z.coerce.number().int().positive().default(4),
  /**
   * When the live-session limit is hit, close the least-recently-used *idle*
   * session instead of rejecting the request. Busy sessions and sessions with
   * a pending approval are never evicted.
   */
  evictIdle: z.boolean().default(true),
  /**
   * Agent process reuse:
   *   auto — reuse only for agents whose catalog entry sets `multiplex: true`
   *   on   — reuse every agent (experimental)
   *   off  — one process per session (previous behaviour)
   */
  multiplex: z.enum(["auto", "on", "off"]).default("auto"),
  /** Partition shared processes per workspace instead of per agent. */
  poolByWorkspace: z.boolean().default(false),
  /** Reap a shared agent process after this much idle time (0 = never). */
  agentIdleMs: z.coerce.number().int().min(0).default(600_000),
  maxAgentProcesses: z.coerce.number().int().positive().default(8),
  allowProbe: z.boolean().default(false),
  maxBufferEvents: z.coerce.number().int().positive().default(10_000),
  maxBufferBytes: z.coerce.number().int().positive().default(8 * 1024 * 1024),
  /**
   * agentId → absolute path to an executable or a directory containing it.
   * Highest-priority resolution; everything else is discovered from PATH.
   */
  agentPathOverrides: z.record(z.string(), z.string()).default({}),
  logLevel: z.string().default("info"),
  catalogPath: z.string().optional(),
  webRoot: z.string().optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/** `id=/abs/path,id=/abs/path` — commas separate entries, not paths. */
function parseAgentPaths(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const id = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (id && value) out[id] = value;
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const roots = env.AGENT_GATEWAY_WORKSPACE_ROOTS
    ? env.AGENT_GATEWAY_WORKSPACE_ROOTS.split(path.delimiter).filter(Boolean)
    : [];

  return ConfigSchema.parse({
    port: env.AGENT_GATEWAY_PORT,
    host: env.AGENT_GATEWAY_HOST || "127.0.0.1",
    token: env.AGENT_GATEWAY_TOKEN || undefined,
    dataDir: dataDir(env),
    workspaceRoots: roots,
    approvalTimeoutMs: env.AGENT_GATEWAY_APPROVAL_TIMEOUT_MS,
    defaultApproval: env.AGENT_GATEWAY_DEFAULT_APPROVAL || undefined,
    startTimeoutMs: env.AGENT_GATEWAY_START_TIMEOUT_MS,
    maxConcurrentSessions: env.AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS,
    evictIdle: bool(env.AGENT_GATEWAY_EVICT_IDLE, true),
    multiplex:
      env.AGENT_GATEWAY_MULTIPLEX === "auto" ||
      env.AGENT_GATEWAY_MULTIPLEX === "on" ||
      env.AGENT_GATEWAY_MULTIPLEX === "off"
        ? env.AGENT_GATEWAY_MULTIPLEX
        : "auto",
    poolByWorkspace: bool(env.AGENT_GATEWAY_POOL_BY_WORKSPACE),
    agentIdleMs: env.AGENT_GATEWAY_AGENT_IDLE_MS,
    maxAgentProcesses: env.AGENT_GATEWAY_MAX_AGENT_PROCESSES,
    allowProbe: bool(env.AGENT_GATEWAY_ALLOW_PROBE),
    maxBufferEvents: env.AGENT_GATEWAY_MAX_BUFFER_EVENTS,
    maxBufferBytes: env.AGENT_GATEWAY_MAX_BUFFER_BYTES,
    agentPathOverrides: parseAgentPaths(env.AGENT_GATEWAY_AGENT_PATHS),
    logLevel: env.AGENT_GATEWAY_LOG_LEVEL || "info",
    catalogPath: env.AGENT_GATEWAY_CATALOG || undefined,
    webRoot: env.AGENT_GATEWAY_WEB_ROOT || undefined,
  });
}
