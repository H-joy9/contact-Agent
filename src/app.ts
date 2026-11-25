import path from "node:path";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { loadCatalog } from "./agents/catalog.js";
import { cleanupStale } from "./agents/pids.js";
import { discover, initAgentState } from "./agents/discovery.js";
import type { AgentEntry, DiscoveredAgent } from "./agents/types.js";
import { A2AExecutor } from "./a2a/executor.js";
import { A2ATaskStore } from "./a2a/task-store.js";
import { ModelRegistry } from "./compat/models.js";
import { ApprovalBroker } from "./core/approval-broker.js";
import { EventBus } from "./core/event-bus.js";
import { SessionManager } from "./core/session-manager.js";
import { SessionStore } from "./store/sessions.js";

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
  discover: () => DiscoveredAgent[];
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

  const approval = new ApprovalBroker({
    timeoutMs: config.approvalTimeoutMs,
    emit: (sessionId, type, data) => {
      bus.emit(sessionId, { type, data });
    },
  });

  const models = new ModelRegistry(config.dataDir);
  const manager = new SessionManager({ config, catalog, bus, store, approval, models, log });
  const tasks = new A2ATaskStore(config.dataDir);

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
    a2a: undefined as unknown as A2AExecutor,
    discover: () => discover(catalog, { dataRoot: config.dataDir }),
  };

  context.a2a = new A2AExecutor(context, tasks);
  return context;
}
