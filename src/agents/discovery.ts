import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findExecutable, isWindows } from "../platform/paths.js";
import { nowIso } from "../util/time.js";
import type { AgentEntry, DiscoveredAgent } from "./types.js";

const runtimeErrors = new Map<string, NonNullable<DiscoveredAgent["lastError"]>>();

/** Successful probe verdicts (ACP handshake). Beats the pessimistic npx `unknown`. */
const probedOk = new Set<string>();

/**
 * Where the runtime verdicts persist. Both maps survive gateway restarts —
 * without this, every restart would downgrade probed npx agents back to
 * "unknown" and erase recorded errors. Loaded lazily on first access.
 */
let stateFile: string | null = null;
let stateLoaded = false;

interface PersistedAgentState {
  probedOk?: string[];
  errors?: Record<string, NonNullable<DiscoveredAgent["lastError"]>>;
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

function persist(dataRoot: string): void {
  if (!stateFile) stateFile = path.join(dataRoot, "agent-state.json");
  try {
    const payload: PersistedAgentState = {
      probedOk: [...probedOk],
      errors: Object.fromEntries(runtimeErrors),
    };
    writeAtomic(stateFile, JSON.stringify(payload, null, 2));
  } catch {
    /* state persistence is best-effort; verdicts stay in memory */
  }
}

function loadState(dataRoot: string): void {
  if (stateLoaded) return;
  stateLoaded = true;
  stateFile = path.join(dataRoot, "agent-state.json");
  try {
    if (!existsSync(stateFile)) return;
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as PersistedAgentState;
    for (const id of parsed.probedOk ?? []) probedOk.add(id);
    for (const [id, err] of Object.entries(parsed.errors ?? {})) runtimeErrors.set(id, err);
  } catch {
    /* unreadable state starts fresh; re-verification will repopulate */
  }
}

/**
 * Pin the state file to the gateway data dir and hydrate verdicts. Call once at
 * startup so writes that happen before the first `discover()` (e.g. a session
 * handshake) still land next to the rest of the gateway state.
 */
export function initAgentState(dataRoot: string): void {
  loadState(dataRoot);
}

export function setAgentError(
  id: string,
  error: { code: string; message: string; details?: Record<string, unknown> },
): void {
  runtimeErrors.set(id, { ...error, at: nowIso() });
  probedOk.delete(id);
  persist(stateFile ? path.dirname(stateFile) : path.join(process.cwd(), "data"));
  notifyStateChange();
}

export function clearAgentError(id: string): void {
  runtimeErrors.delete(id);
  persist(stateFile ? path.dirname(stateFile) : path.join(process.cwd(), "data"));
  notifyStateChange();
}

/** Record that a live ACP handshake with this agent succeeded. */
export function markProbedOk(id: string): void {
  probedOk.add(id);
  persist(stateFile ? path.dirname(stateFile) : path.join(process.cwd(), "data"));
  notifyStateChange();
}

/**
 * Verdict changes are rare and explicit; callers that cache discovery results
 * (the HTTP layer does) subscribe here to drop the cache immediately instead
 * of waiting for a TTL.
 */
const stateListeners = new Set<() => void>();

export function onAgentStateChange(cb: () => void): () => void {
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}

function notifyStateChange(): void {
  for (const cb of stateListeners) {
    try {
      cb();
    } catch {
      /* a broken listener must not break state writes */
    }
  }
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
  loadState(dataRoot);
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
