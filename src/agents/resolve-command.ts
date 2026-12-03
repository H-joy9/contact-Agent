import { existsSync, statSync } from "node:fs";
import path from "node:path";
import {
  executableCandidates,
  expandHome,
  findExecutable,
  isWindows,
} from "../platform/paths.js";
import type { AgentEntry, ResolveVia } from "./types.js";

/** Runtime-configurable per-agent executable overrides. */
export interface CommandOverrides {
  /** agentId → absolute path to an executable **or** a directory containing it. */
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

/**
 * Normalize a user-supplied path: trim, drop the quotes Windows "Copy as path"
 * adds, expand `~`, and require an absolute result. Returns null when unusable.
 */
export function normalizeUserPath(raw: string): string | null {
  let value = raw.trim();
  while (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (!value) return null;
  const expanded = expandHome(value);
  if (!path.isAbsolute(expanded)) return null;
  return path.resolve(expanded);
}

/** Directory names an override directory is searched for, in order. */
function entryNames(entry: AgentEntry): string[] {
  const names = [entry.launch.bin, entry.detect[0]].filter(
    (name): name is string => typeof name === "string" && name.length > 0,
  );
  return [...new Set(names)];
}

function findInDir(dir: string, names: string[], env: NodeJS.ProcessEnv): string | null {
  for (const name of names) {
    for (const candidate of executableCandidates(name, env)) {
      const hit = findExecutable(path.join(dir, candidate), env);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * A directory override covers both layouts seen in the wild:
 *   <dir>/<bin>            npm global shims (kimi, codex-acp)
 *   <dir>/<bin>/<bin>.exe  qoder (`~/.qoder/bin/qodercli/qodercli.exe`)
 * Only one level deep and only exact names — never a recursive or "newest
 * file" scan.
 */
function resolveDirectoryOverride(
  dir: string,
  entry: AgentEntry,
  env: NodeJS.ProcessEnv,
): string | null {
  const names = entryNames(entry);
  const direct = findInDir(dir, names, env);
  if (direct) return direct;
  for (const name of names) {
    const nested = path.join(dir, name);
    try {
      if (!statSync(nested).isDirectory()) continue;
    } catch {
      continue;
    }
    const hit = findInDir(nested, names, env);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve a user-supplied override *without* falling back to automatic
 * discovery. The save endpoint uses this to reject paths that would silently
 * resolve to something else at launch time.
 */
export function resolveUserOverride(
  raw: string,
  entry: AgentEntry,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; hitDir: string } | null {
  const target = normalizeUserPath(raw);
  if (!target) return null;

  let isDirectory = false;
  try {
    const stat = statSync(target);
    if (stat.isFile()) {
      const hit = findExecutable(target, env);
      return hit ? { command: hit, hitDir: path.dirname(hit) } : null;
    }
    isDirectory = stat.isDirectory();
  } catch {
    return null;
  }
  if (!isDirectory) return null;

  const hit = resolveDirectoryOverride(target, entry, env);
  return hit ? { command: hit, hitDir: path.dirname(hit) } : null;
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
 *   override (file or directory) → managed dir → PATH → npx
 *
 * An override keeps the recipe's own args: for `npx` entries that means the
 * `-y package@version` bootstrap is *not* added, which is exactly right when
 * the user points at a locally installed executable.
 */
export function resolveCommand(input: ResolveInput): ResolvedCommand | null {
  const { entry, dataRoot } = input;
  const root = input.root ?? process.cwd();
  const env: Record<string, string> = {
    ...((input.env ?? process.env) as Record<string, string>),
    ...(entry.launch.env ?? {}),
  };
  const args = (entry.launch.args ?? []).map((arg) => expandPlaceholders(arg, root));

  const override = input.overrides?.pathOverrides?.[entry.id];
  if (override) {
    const hit = resolveUserOverride(override, entry, env);
    // An unusable override falls through to automatic resolution instead of
    // making the agent disappear — the save endpoint rejects bad paths up front.
    if (hit) {
      return { command: hit.command, args, env, via: "override", hitDir: hit.hitDir };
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
        findExecutable(entry.launch.bin ?? "", env) ?? findExecutable(entry.detect[0] ?? "", env);
      return hit ? { command: hit, args, env, via: "path", hitDir: path.dirname(hit) } : null;
    }

    case "path": {
      const hit = findExecutable(entry.launch.bin ?? "", env);
      return hit ? { command: hit, args, env, via: "path", hitDir: path.dirname(hit) } : null;
    }

    case "npx": {
      const npx = findExecutable("npx", env);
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