import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { findExecutable, isWindows } from "../platform/paths.js";
import type { AgentEntry, ResolveVia } from "./types.js";

/** Runtime-configurable search roots and per-agent executable overrides. */
export interface CommandOverrides {
  /** Extra directories appended to the search path (lowest priority). */
  extraDirs?: string[];
  /** agentId → absolute executable path. Highest priority. */
  pathOverrides?: Record<string, string>;
}

export interface ResolveInput {
  entry: AgentEntry;
  dataRoot: string;
  /** Base for `${ROOT}` expansion; defaults to the process cwd. */
  root?: string;
  overrides?: CommandOverrides;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Where the command came from — surfaced to the UI and used for state. */
  via: ResolveVia;
  hitDir?: string;
}

export function expandPlaceholders(value: string, root = process.cwd()): string {
  return value.replaceAll("${ROOT}", root);
}

/** Keep only usable extra roots: absolute, existing directories, de-duplicated. */
export function validExtraDirs(dirs: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (!raw || !path.isAbsolute(raw)) continue;
    try {
      if (!statSync(raw).isDirectory()) continue;
    } catch {
      continue;
    }
    const resolved = path.resolve(raw);
    const key = isWindows ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function viaOf(command: string, extraDirs: string[]): ResolveVia {
  const dir = path.dirname(command);
  const key = isWindows ? dir.toLowerCase() : dir;
  for (const extra of extraDirs) {
    const normalized = isWindows ? extra.toLowerCase() : extra;
    if (key === normalized) return "extra";
  }
  return "path";
}

function bundledCommand(root: string, bin: string): string | null {
  const base = path.join(root, "node_modules", ".bin", bin);
  const candidates = isWindows ? [base, `${base}.cmd`, `${base}.exe`] : [base];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * The single place that turns a catalog recipe into a launchable command.
 *
 * Discovery and launching both call this, so "shown as ready" and "can start"
 * can never disagree again. Resolution order:
 *
 *   override → managed dir → PATH (+ extra dirs) → npx
 */
export function resolveCommand(input: ResolveInput): ResolvedCommand | null {
  const { entry, dataRoot } = input;
  const root = input.root ?? process.cwd();
  const env: Record<string, string> = {
    ...((input.env ?? process.env) as Record<string, string>),
    ...(entry.launch.env ?? {}),
  };
  const args = (entry.launch.args ?? []).map((arg) => expandPlaceholders(arg, root));
  const extraDirs = validExtraDirs(input.overrides?.extraDirs ?? []);

  const override = input.overrides?.pathOverrides?.[entry.id];
  if (override) {
    const hit = findExecutable(override, env);
    // An unusable override falls through to automatic resolution instead of
    // making the agent disappear — the path is recorded as an error upstream.
    if (hit) {
      return { command: hit, args, env, via: "override", hitDir: path.dirname(hit) };
    }
  }

  switch (entry.launch.kind) {
    case "bundled": {
      const hit = bundledCommand(root, entry.launch.bin ?? entry.id);
      return hit ? { command: hit, args, env, via: "bundled", hitDir: path.dirname(hit) } : null;
    }

    case "binary": {
      // App-managed install location wins over anything on the machine.
      const managed = path.join(dataRoot, "agents", entry.id, entry.launch.bin ?? entry.id);
      const managedHit = findExecutable(managed, env);
      if (managedHit) {
        return { command: managedHit, args, env, via: "managed", hitDir: path.dirname(managedHit) };
      }
      const hit =
        findExecutable(entry.launch.bin ?? "", env, extraDirs) ??
        findExecutable(entry.detect[0] ?? "", env, extraDirs);
      return hit
        ? { command: hit, args, env, via: viaOf(hit, extraDirs), hitDir: path.dirname(hit) }
        : null;
    }

    case "path": {
      const hit = findExecutable(entry.launch.bin ?? "", env, extraDirs);
      return hit
        ? { command: hit, args, env, via: viaOf(hit, extraDirs), hitDir: path.dirname(hit) }
        : null;
    }

    case "npx": {
      const npx = findExecutable("npx", env, extraDirs);
      if (!npx) return null;
      const pkg = entry.launch.version
        ? `${entry.launch.package}@${entry.launch.version}`
        : entry.launch.package;
      return {
        command: npx,
        args: ["-y", pkg ?? "", ...args].filter(Boolean),
        env,
        via: "npx",
      };
    }

    default:
      return null;
  }
}