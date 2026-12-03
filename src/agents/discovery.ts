import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findExecutable } from "../platform/paths.js";
import { parseLegacyExit } from "../util/exit-code.js";
import { nowIso } from "../util/time.js";
import { resolveCommand, type CommandOverrides } from "./resolve-command.js";
import type { AgentEntry, AgentState, DiscoveredAgent } from "./types.js";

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

/** Rewrite persisted errors from the pre-exit-decoding message format. */
function upgradeLegacyExit(
  err: NonNullable<DiscoveredAgent["lastError"]>,
): NonNullable<DiscoveredAgent["lastError"]> {
  const legacy = parseLegacyExit(err.message);
  if (!legacy) return err;
  return {
    ...err,
    message: `agent exited: ${legacy.exit.summary}`,
    details: {
      ...(err.details ?? {}),
      exitCode: legacy.code,
      exitHex: legacy.exit.hex,
      exitKind: legacy.exit.kind,
      signal: legacy.signal,
    },
  };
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
    for (const [id, err] of Object.entries(parsed.errors ?? {})) {
      runtimeErrors.set(id, upgradeLegacyExit(err));
    }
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

function hasAllRequires(entry: AgentEntry): boolean {
  return (entry.requires ?? []).every((bin) => findExecutable(bin) !== null);
}

/**
 * `npx` only proves npx exists — the package may still need downloading, so it
 * stays `unknown` until an ACP handshake confirms it.
 */
function stateFor(via: string | undefined, id: string): AgentState {
  if (via === undefined) return "not_installed";
  if (via === "npx") return probedOk.has(id) ? "ready" : "unknown";
  return "ready";
}

export function discover(
  entries: AgentEntry[],
  opts: {
    dataRoot?: string;
    includeUnsupported?: boolean;
    overrides?: CommandOverrides;
  } = {},
): DiscoveredAgent[] {
  const dataRoot = opts.dataRoot ?? path.join(process.cwd(), "data");
  loadState(dataRoot);
  const results: DiscoveredAgent[] = [];

  for (const entry of entries) {
    // One resolver for both discovery and launching: "shown as ready" and
    // "can start" can no longer disagree.
    const resolved = resolveCommand({ entry, dataRoot, overrides: opts.overrides });
    // `npx` only proves that npx exists — its declared dependencies must be
    // present too, and the package is only downloaded on first launch.
    const discovered =
      resolved !== null && (entry.launch.kind !== "npx" || hasAllRequires(entry));

    results.push({
      id: entry.id,
      name: entry.name,
      entry,
      integrated: true,
      discovered,
      state: discovered ? stateFor(resolved?.via, entry.id) : "not_installed",
      source: entry.source,
      path: discovered ? resolved?.command : undefined,
      resolvedVia: discovered ? resolved?.via : undefined,
      resolvedDir: discovered ? resolved?.hitDir : undefined,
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
