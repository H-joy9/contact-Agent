import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { GatewayError } from "../core/errors.js";
import { findExecutable, isWindows } from "../platform/paths.js";
import { RingBuffer } from "../util/ring-buffer.js";
import type { AgentEntry, LaunchSpec } from "./types.js";

export interface SpawnedAgent {
  child: ChildProcess;
  stderrTail(): string[];
  killTree(): Promise<void>;
}

export function expandPlaceholders(value: string, root = process.cwd()): string {
  return value.replaceAll("${ROOT}", root);
}

export async function resolveLaunch(
  entry: AgentEntry,
  workspace: string,
  opts: { dataRoot?: string; root?: string } = {},
): Promise<LaunchSpec> {
  const root = opts.root ?? process.cwd();
  const dataRoot = opts.dataRoot ?? path.join(root, "data");
  const launch = entry.launch;
  const args = (launch.args ?? []).map((a) => expandPlaceholders(a, root));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(launch.env ?? {}),
  };

  let command: string | null = null;
  let commandArgs: string[] = args;

  switch (launch.kind) {
    case "path": {
      command = findExecutable(launch.bin ?? "", env);
      break;
    }
    case "npx": {
      command = findExecutable("npx", env);
      const pkg = launch.version ? `${launch.package}@${launch.version}` : launch.package;
      commandArgs = ["-y", pkg ?? "", ...args].filter(Boolean);
      break;
    }
    case "bundled": {
      const base = path.join(root, "node_modules", ".bin", launch.bin ?? entry.id);
      const candidates = isWindows ? [base, `${base}.cmd`, `${base}.exe`] : [base];
      command = candidates.find((p) => existsSync(p)) ?? null;
      break;
    }
    case "binary": {
      const p = path.join(dataRoot, "agents", entry.id, launch.bin ?? entry.id);
      command = existsSync(p) ? p : null;
      break;
    }
  }

  if (!command) {
    throw new GatewayError("AGENT_NOT_READY", `cannot resolve launch command for ${entry.id}`, {
      kind: launch.kind,
      bin: launch.bin,
      package: launch.package,
    });
  }

  for (const required of entry.requires ?? []) {
    if (!findExecutable(required, env)) {
      throw new GatewayError("AGENT_NOT_READY", `required command not found: ${required}`, {
        agent: entry.id,
        requires: entry.requires,
      });
    }
  }

  return { command, args: commandArgs, env, cwd: path.resolve(workspace) };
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
