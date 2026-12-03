import path from "node:path";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { loadCatalog } from "./agents/catalog.js";
import { cleanupStale } from "./agents/pids.js";
import { discover, initAgentState, onAgentStateChange } from "./agents/discovery.js";
import type { AgentEntry, DiscoveredAgent } from "./agents/types.js";
import { A2AExecutor } from "./a2a/executor.js";
import { A2ATaskStore } from "./a2a/task-store.js";
import { ModelRegistry } from "./compat/models.js";
import { ApprovalBroker } from "./core/approval-broker.js";
import { EventBus } from "./core/event-bus.js";
import { SessionManager } from "./core/session-manager.js";
import { SessionStore } from "./store/sessions.js";
import { SettingsStore } from "./store/settings.js";

export interface AppContext {
  config: Config;
  log: Logger;
  catalog: AgentEntry[];
  bus: EventBus;
  store: SessionStore;
  approval: ApprovalBroker;
  models: ModelRegistry;
  manager: SessionManager;
  tasks: A2ATaskStore;
  a2a: A2AExecutor;
  /** Runtime-mutable gateway settings (approval policy). */
  settings: SettingsStore;
  /** Cached discovery; pass `{ refresh: true }` to force a filesystem rescan. */
  discover: (opts?: { refresh?: boolean }) => DiscoveredAgent[];
  /** Drop the discovery cache (e.g. after the search roots changed). */
  invalidateDiscovery: () => void;
}

export function createContext(config: Config, log: Logger): AppContext {
  const catalog = loadCatalog(
    config.catalogPath
      ? {
          snapshotPath: config.catalogPath,
          overridesPath: path.join(process.cwd(), "catalog", "overrides.json"),
        }
      : {},
  );

  initAgentState(config.dataDir);

  try {
    const killed = cleanupStale(config.dataDir);
    if (killed.length > 0) {
      log.warn({ killed }, "cleaned up stale agent processes");
    }
  } catch (err) {
    log.warn({ err }, "stale process cleanup failed");
  }

  const store = new SessionStore(config.dataDir);
  const bus = new EventBus({
    maxEvents: config.maxBufferEvents,
    maxBytes: config.maxBufferBytes,
    onEvent: (sessionId, event) => {
      try {
        store.append(sessionId, event);
      } catch (err) {
        log.warn({ err, sessionId }, "failed to append transcript");
      }
    },
  });
  // Restart recovery: continue each session's seq counter from its persisted
  // transcript tail so new events never reuse seqs already in the JSONL.
  try {
    const restored = store.restoreSeqs(bus);
    if (restored > 0) log.info({ sessions: restored }, "restored event seqs from transcripts");
  } catch (err) {
    log.warn({ err }, "seq restoration failed; counters start at 0");
  }

  // A previous gateway process is gone, so a session it left "live" has no
  // host behind it. Mark those "dead" (resumable), not "closed", so the
  // archive reports the truth and the "send a message to resume" hint applies.
  try {
    const LIVE_STATES = new Set(["starting", "ready", "busy", "waiting_approval"]);
    let stale = 0;
    for (const meta of store.list()) {
      if (!LIVE_STATES.has(meta.state)) continue;
      store.patch(meta.id, { state: "dead" });
      stale += 1;
    }
    if (stale > 0) log.info({ sessions: stale }, "marked stale sessions as dead");
  } catch (err) {
    log.warn({ err }, "stale session reconciliation failed");
  }

  const approval = new ApprovalBroker({
    timeoutMs: config.approvalTimeoutMs,
    emit: (sessionId, type, data) => {
      bus.emit(sessionId, { type, data });
    },
  });

  const models = new ModelRegistry(config.dataDir);
  // Runtime settings (approval policy, agent search roots) — env seeds the
  // initial value; anything saved from the UI wins across restarts.
  const settings = new SettingsStore(config.dataDir, {
    defaultApproval: config.defaultApproval,
    agentDirs: config.agentDirs,
    agentPathOverrides: config.agentPathOverrides,
  });
  const commandOverrides = (): { extraDirs: string[]; pathOverrides: Record<string, string> } => {
    const current = settings.get();
    return { extraDirs: current.agentDirs, pathOverrides: current.agentPathOverrides };
  };
  const manager = new SessionManager({
    config,
    catalog,
    bus,
    store,
    approval,
    models,
    log,
    commandOverrides,
  });
  const tasks = new A2ATaskStore(config.dataDir);

  // Discovery is a filesystem scan (PATH lookups for every entry): measured
  // ~600ms on a busy Windows PATH. Cache it briefly; explicit rescans pass
  // refresh, and verdict changes (handshake/errors) bust the cache immediately.
  let discoveryCache: ReturnType<typeof discover> | null = null;
  let discoveryCacheAt = 0;
  const DISCOVERY_TTL_MS = 30_000;
  const discoverCached = (opts: { refresh?: boolean } = {}) => {
    const now = Date.now();
    if (!opts.refresh && discoveryCache && now - discoveryCacheAt < DISCOVERY_TTL_MS) {
      return discoveryCache;
    }
    discoveryCache = discover(catalog, {
      dataRoot: config.dataDir,
      overrides: commandOverrides(),
    });
    discoveryCacheAt = now;
    return discoveryCache;
  };
  const invalidateDiscovery = (): void => {
    discoveryCache = null;
  };
  onAgentStateChange(invalidateDiscovery);

  const context: AppContext = {
    config,
    log,
    catalog,
    bus,
    store,
    approval,
    models,
    manager,
    tasks,
    settings,
    a2a: undefined as unknown as A2AExecutor,
    discover: discoverCached,
    invalidateDiscovery,
  };

  context.a2a = new A2AExecutor(context, tasks);
  return context;
}
