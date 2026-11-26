/**
 * One-at-a-time agent installer.
 *
 * `npm install -g` can run for minutes, so installs run as background jobs and
 * the UI polls. Jobs are strictly sequential (one npm process at a time) to
 * avoid npm cache contention. Package names always come from the server-side
 * catalog — never from the request body.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { loadCatalog } from "./catalog.js";
import { resolveLaunch } from "./launcher.js";
import { markProbedOk } from "./discovery.js";
import { probeAgent } from "../core/acp-host.js";
import type { InstallSpec } from "./types.js";

export type InstallJobState = "running" | "ok" | "failed";

export interface InstallJob {
  agentId: string;
  state: InstallJobState;
  startedAt: string;
  finishedAt?: string;
  /** Command we ran, for transparency. */
  command: string;
  /** Trailing stdout/stderr tail (capped). */
  output: string;
  exitCode?: number;
  /** Set after the post-install ACP probe: handshake with the freshly installed agent. */
  probe?: { ok: boolean; error?: string };
}

const jobs = new Map<string, InstallJob>();
let current: Promise<void> = Promise.resolve();

const OUTPUT_CAP = 8_000;

function npmCommand(spec: Extract<InstallSpec, { kind: "npm" }>): {
  command: string;
  args: string[];
} {
  const pkg = spec.version ? `${spec.package}@${spec.version}` : spec.package;
  return { command: "npm", args: ["install", "-g", pkg] };
}

function runNpm(args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("npm", args, { shell: process.platform === "win32" });
    let output = "";
    const capture = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
    child.on("error", (err) => resolve({ code: 1, output: `${output}\n${err.message}` }));
  });
}

/** Sequential queue so concurrent requests don't race npm's cache. */
function enqueue(job: InstallJob, work: () => Promise<void>): void {
  current = current
    .then(work)
    .catch(() => {
      /* job state already recorded */
    })
    .finally(() => {
      if (jobs.get(job.agentId) === job) {
        /* keep terminal state for polling */
      }
    });
}

export function getInstallJob(agentId: string): InstallJob | null {
  return jobs.get(agentId) ?? null;
}

export function resolveInstallSpec(agentId: string): InstallSpec | null {
  const entry = loadCatalog().find((agent) => agent.id === agentId);
  return entry?.install ?? null;
}

/**
 * Start an install for `agentId`. A successful npm run is followed by an ACP
 * probe (initialize + session/new); a passing handshake marks the agent ready
 * for discovery. Returns the existing job if one is already queued/running.
 */
export function startInstall(
  agentId: string,
  spec: InstallSpec,
  opts: {
    dataRoot?: string;
    /**
     * Called with the freshly installed agent's `configOptions`. The install
     * probe is the first time a new version introduces itself, so this is the
     * natural moment to refresh its model list — otherwise the cache would
     * keep showing the previous version's models until the next session.
     */
    onProbe?: (agentId: string, configOptions: Record<string, unknown>[]) => void;
  } = {},
): InstallJob {
  const existing = jobs.get(agentId);
  if (existing && existing.state === "running") return existing;

  const { command, args } = npmCommand(spec as Extract<InstallSpec, { kind: "npm" }>);
  const job: InstallJob = {
    agentId,
    state: "running",
    startedAt: new Date().toISOString(),
    command: `${command} ${args.join(" ")}`,
    output: "",
  };
  jobs.set(agentId, job);

  enqueue(job, async () => {
    const result = await runNpm(args);
    job.exitCode = result.code;
    job.output = result.output.trim();
    job.state = result.code === 0 ? "ok" : "failed";
    if (job.state === "ok") {
      // Install alone proves nothing — shake hands with the freshly installed
      // agent (ACP initialize + session/new) so the UI can report "usable",
      // not just "npm exited 0".
      try {
        const entry = loadCatalog().find((agent) => agent.id === agentId);
        if (entry) {
          const launch = await resolveLaunch(entry, process.cwd(), {
            dataRoot: opts.dataRoot ?? path.join(process.cwd(), "data"),
          });
          const probe = await probeAgent(launch, 30_000);
          job.probe = { ok: probe.ok, error: probe.error };
          if (probe.ok) {
            markProbedOk(agentId);
            opts.onProbe?.(agentId, probe.configOptions ?? []);
          }
        } else {
          job.probe = { ok: false, error: "agent disappeared from catalog" };
        }
      } catch (err) {
        job.probe = { ok: false, error: (err as Error).message };
      }
    }
    job.finishedAt = new Date().toISOString();
  });

  return job;
}
