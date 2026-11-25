import { existsSync } from "node:fs";
import path from "node:path";
import { findExecutable, isWindows } from "../platform/paths.js";
import { nowIso } from "../util/time.js";
import type { AgentEntry, DiscoveredAgent } from "./types.js";

const runtimeErrors = new Map<string, NonNullable<DiscoveredAgent["lastError"]>>();

/** Successful probe verdicts (ACP handshake). Beats the pessimistic npx `unknown`. */
const probedOk = new Set<string>();

export function setAgentError(
  id: string,
  error: { code: string; message: string; details?: Record<string, unknown> },
): void {
  runtimeErrors.set(id, { ...error, at: nowIso() });
  probedOk.delete(id);
}

export function clearAgentError(id: string): void {
  runtimeErrors.delete(id);
}

/** Record that a live ACP handshake with this agent succeeded. */
export function markProbedOk(id: string): void {
  probedOk.add(id);
}

export const KNOWN_CANDIDATES = [
  "claude",
  "codex",
  "gemini",
  "qodercli",
  "cursor-agent",
  "copilot",
  "goose",
  "kimi",
  "aider",
  "opencode",
  "amp",
  "pi",
];

function resolveBundled(bin: string): string | null {
  const base = path.join(process.cwd(), "node_modules", ".bin", bin);
  const candidates = isWindows ? [base, `${base}.cmd`, `${base}.exe`] : [base];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function resolveBinary(id: string, bin: string, dataRoot: string): string | null {
  const p = path.join(dataRoot, "agents", id, bin);
  return existsSync(p) ? p : null;
}

function hasAllRequires(entry: AgentEntry): boolean {
  return (entry.requires ?? []).every((bin) => findExecutable(bin) !== null);
}

export function discover(
  entries: AgentEntry[],
  opts: { dataRoot?: string; includeUnsupported?: boolean } = {},
): DiscoveredAgent[] {
  const dataRoot = opts.dataRoot ?? path.join(process.cwd(), "data");
  const results: DiscoveredAgent[] = [];

  for (const entry of entries) {
    let resolvedPath: string | undefined;
    let discovered = false;

    switch (entry.launch.kind) {
      case "bundled": {
        const p = resolveBundled(entry.launch.bin ?? entry.id);
        discovered = p !== null;
        resolvedPath = p ?? undefined;
        break;
      }
      case "npx": {
        const npx = findExecutable("npx");
        discovered = npx !== null && hasAllRequires(entry);
        resolvedPath = npx ?? undefined;
        break;
      }
      case "binary": {
        // Preferred home is the gateway data dir; fall back to PATH because
        // npm-installed CLIs (e.g. kimi.exe via @moonshot-ai/kimi-code) land there.
        const p =
          resolveBinary(entry.id, entry.launch.bin ?? entry.id, dataRoot) ??
          findExecutable(entry.launch.bin ?? "") ??
          findExecutable(entry.detect[0] ?? "");
        discovered = p !== null;
        resolvedPath = p ?? undefined;
        break;
      }
      case "path": {
        const p = findExecutable(entry.launch.bin ?? "");
        discovered = p !== null;
        resolvedPath = p ?? undefined;
        break;
      }
    }

    // `npx` only proves that npx exists — the package may need a network install
    // on first run, so it is not "ready" until a probe confirms it. A recorded
    // successful handshake (e.g. right after install) upgrades it to ready.
    const state = discovered
      ? entry.launch.kind === "npx"
        ? probedOk.has(entry.id)
          ? "ready"
          : "unknown"
        : "ready"
      : "not_installed";
    results.push({
      id: entry.id,
      name: entry.name,
      entry,
      integrated: true,
      discovered,
      state,
      source: entry.source,
      path: resolvedPath,
      version: entry.launch.version,
      capabilities: entry.capabilities,
      lastError: runtimeErrors.get(entry.id) ?? null,
      lastCheckedAt: nowIso(),
    });
  }

  if (opts.includeUnsupported !== false) {
    const covered = new Set(entries.flatMap((e) => e.detect.map((d) => d.toLowerCase())));
    for (const name of KNOWN_CANDIDATES) {
      if (covered.has(name.toLowerCase())) continue;
      const p = findExecutable(name);
      if (!p) continue;
      results.push({
        id: name,
        name,
        entry: null,
        integrated: false,
        discovered: true,
        state: "unsupported",
        source: null,
        path: p,
        lastError: null,
        lastCheckedAt: nowIso(),
      });
    }
  }

  return results;
}
