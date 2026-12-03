import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { GatewayError } from "../core/errors.js";
import { findExecutable, isWindows } from "../platform/paths.js";
import { RingBuffer } from "../util/ring-buffer.js";
import { resolveCommand, type CommandOverrides } from "./resolve-command.js";
import type { AgentEntry, LaunchSpec } from "./types.js";

export { expandPlaceholders } from "./resolve-command.js";

export interface SpawnedAgent {
  child: ChildProcess;
  stderrTail(): string[];
  killTree(): Promise<void>;
}

export interface ResolveLaunchOptions {
  dataRoot?: string;
  root?: string;
  /** Extra search roots / per-agent path overrides from runtime settings. */
  overrides?: CommandOverrides;
}

/**
 * Turns a catalog recipe into a spawn spec. Delegates the lookup to
 * `resolveCommand` so discovery and launching share one set of rules.
 */
export async function resolveLaunch(
  entry: AgentEntry,
  workspace: string,
  opts: ResolveLaunchOptions = {},
): Promise<LaunchSpec> {
  const root = opts.root ?? process.cwd();
  const dataRoot = opts.dataRoot ?? path.join(root, "data");

  const resolved = resolveCommand({ entry, dataRoot, root, overrides: opts.overrides });
  if (!resolved) {
    throw new GatewayError("AGENT_NOT_READY", `cannot resolve launch command for ${entry.id}`, {
      kind: entry.launch.kind,
      bin: entry.launch.bin,
      package: entry.launch.package,
    });
  }

  // Dependency checks deliberately ignore `extraDirs`: a user directory must
  // not be able to shadow a system tool an agent relies on.
  for (const required of entry.requires ?? []) {
    if (!findExecutable(required, resolved.env)) {
      throw new GatewayError("AGENT_NOT_READY", `required command not found: ${required}`, {
        agent: entry.id,
        requires: entry.requires,
      });
    }
  }

  return {
    command: resolved.command,
    args: resolved.args,
    env: resolved.env,
    cwd: path.resolve(workspace),
  };
}

export function spawnAgent(spec: LaunchSpec): SpawnedAgent {
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !isWindows,
  });

  const ring = new RingBuffer<string>(200);
  child.stderr?.on("data", (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (line.trim()) ring.push(line);
    }
  });

  return {
    child,
    stderrTail: () => ring.values(),
    killTree: () => killTree(child),
  };
}

async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;

  if (isWindows) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }

  await new Promise((resolve) => setTimeout(resolve, 800));

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}
