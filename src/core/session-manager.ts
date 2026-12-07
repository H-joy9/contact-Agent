import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import type { AgentEntry } from "../agents/types.js";
import { resolveLaunch } from "../agents/launcher.js";
import type { CommandOverrides } from "../agents/resolve-command.js";
import { clearAgentError, markProbedOk, setAgentError } from "../agents/discovery.js";
import { AgentProcessPool, type ProcessExitInfo, type ProcessLease } from "./agent-pool.js";
import type { Logger } from "../logger.js";
import { currentModelOf, type ModelRegistry } from "../compat/models.js";
import type { SessionStore } from "../store/sessions.js";
import { newId } from "../util/id.js";
import { describeExit } from "../util/exit-code.js";
import { nowIso } from "../util/time.js";
import { AgentConnection, AgentSession } from "./acp-host.js";
import type { ApprovalBroker } from "./approval-broker.js";
import { GatewayError, toGatewayError } from "./errors.js";
import type { EventBus } from "./event-bus.js";
import { normalizeUpdate } from "./normalize.js";
import type { GatewayEvent, SessionMeta, SessionState } from "./types.js";

export interface SessionManagerDeps {
  config: Config;
  catalog: AgentEntry[];
  bus: EventBus;
  store: SessionStore;
  approval: ApprovalBroker;
  models: ModelRegistry;
  log: Logger;
  /** Runtime search roots / per-agent path overrides (see GatewaySettings). */
  commandOverrides?: () => CommandOverrides;
}

interface LiveSession {
  meta: SessionMeta;
  process: AgentConnection;
  session: AgentSession;
  lease: ProcessLease;
  turnId?: string;
  /** Ends the current turn exactly once (prompt settled, close or exit). */
  finishTurn?: (stopReason: string) => void;
  /** Set while closing so turn teardown does not resurrect the session state. */
  closing?: boolean;
  unsub: () => void;
  configOptions: Record<string, unknown>[];
  /** In-memory LRU clock, updated on every event/turn; never written to disk. */
  lastUsedAt: number;
}

export interface TurnHandle {
  turnId: string;
  done: Promise<void>;
}

export interface CreateSessionRequest {
  agent: string;
  workspace: string;
  title?: string;
  additionalDirectories?: string[];
}

/** How a send() call resolved the session — reported to the caller in the first SSE event. */
export type SessionPath = "created" | "attached" | "resumed";

export function validateWorkspace(workspace: string, roots: string[] = []): string {
  if (!workspace || !path.isAbsolute(workspace)) {
    throw new GatewayError("INVALID_WORKSPACE", "workspace must be an absolute path", { workspace });
  }
  const resolved = path.resolve(workspace);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new GatewayError("INVALID_WORKSPACE", "workspace does not exist or is not a directory", {
      workspace: resolved,
    });
  }
  if (roots.length > 0) {
    const allowed = roots.some((root) => {
      const rel = path.relative(path.resolve(root), resolved);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
    if (!allowed) {
      throw new GatewayError("INVALID_WORKSPACE", "workspace is outside allowed roots", {
        workspace: resolved,
        roots,
      });
    }
  }
  return resolved;
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;

/** Caller-supplied session keys must be URL-safe and reasonably sized. */
export function validateSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new GatewayError(
      "INVALID_REQUEST",
      "sessionId must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$ (caller-generated, URL-safe)",
      { sessionId },
    );
  }
  return sessionId;
}

export class SessionManager {
  private readonly live = new Map<string, LiveSession>();
  /** In-flight starts, keyed by gateway session id (concurrent send dedupe). */
  private readonly starts = new Map<string, Promise<void>>();
  /** Starts reserved but not yet in `live`; keeps capacity from undercounting. */
  private pendingStarts = 0;

  private readonly pool: AgentProcessPool;

  constructor(private readonly deps: SessionManagerDeps) {
    this.pool = new AgentProcessPool({
      dataDir: deps.config.dataDir,
      startTimeoutMs: deps.config.startTimeoutMs,
      idleMs: deps.config.agentIdleMs,
      maxProcesses: deps.config.maxAgentProcesses,
      log: deps.log,
      onExit: (info) => this.handleProcessExit(info),
    });
  }

  /** Live agent processes (one shared process can back several sessions). */
  get processCount(): number {
    return this.pool.processCount;
  }

  private isMultiplexed(entry: AgentEntry): boolean {
    const mode = this.deps.config.multiplex;
    if (mode === "off") return false;
    if (mode === "on") return true;
    return entry.multiplex === true;
  }

  private poolKey(entry: AgentEntry, workspace: string, gatewaySessionId: string, shared: boolean): string {
    if (!shared) return `${entry.id}\u0000session\u0000${gatewaySessionId}`;
    return this.deps.config.poolByWorkspace ? `${entry.id}\u0000${workspace}` : entry.id;
  }

  /** Shared processes start outside the workspace; each session passes its own cwd. */
  private neutralCwd(agentId: string): string {
    const dir = path.join(this.deps.config.dataDir, "agent-runtime", agentId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Count of live sessions (the capacity limit is session-based). */
  get activeCount(): number {
    return this.live.size;
  }

  list(): SessionMeta[] {
    return this.deps.store.list();
  }

  getMeta(id: string): SessionMeta | null {
    const live = this.live.get(id);
    if (live) return live.meta;
    return this.deps.store.get(id);
  }

  /** Patch metadata in both the live session and the store. */
  patchMeta(id: string, patch: Partial<SessionMeta>): void {
    const live = this.live.get(id);
    if (live) Object.assign(live.meta, patch);
    this.deps.store.patch(id, patch);
  }

  isLive(id: string): boolean {
    return this.live.has(id);
  }

  private requireEntry(agentId: string): AgentEntry {
    const entry = this.deps.catalog.find((a) => a.id === agentId);
    if (!entry) {
      throw new GatewayError("AGENT_NOT_FOUND", `unknown agent: ${agentId}`, {
        known: this.deps.catalog.map((a) => a.id),
      });
    }
    return entry;
  }

  /** The least-recently-used session that is safe to close, if any. */
  private evictableSession(): LiveSession | null {
    let victim: LiveSession | null = null;
    for (const live of this.live.values()) {
      // Only idle sessions: a running turn, a pending approval or a starting
      // process must never be killed just to make room.
      if (live.meta.state !== "ready" || live.turnId) continue;
      if (this.deps.approval.listPending(live.meta.id).length > 0) continue;
      if (!victim || live.lastUsedAt < victim.lastUsedAt) victim = live;
    }
    return victim;
  }

  /** Close the LRU idle session; returns false when nothing may be evicted. */
  private async evictIdle(): Promise<boolean> {
    const victim = this.evictableSession();
    if (!victim) return false;
    this.deps.log.info(
      {
        sessionId: victim.meta.id,
        agentId: victim.meta.agentId,
        idleMs: Date.now() - victim.lastUsedAt,
      },
      "evicting least-recently-used session",
    );
    try {
      await this.close(victim.meta.id, "evicted");
    } catch (err) {
      // The session is already out of the live map, so capacity was freed.
      this.deps.log.warn({ err, sessionId: victim.meta.id }, "eviction close failed");
    }
    return true;
  }

  /**
   * Ensure one free slot, evicting idle sessions when configured. Throws
   * CONCURRENCY_LIMIT only when the limit is full of sessions that must not
   * be interrupted (busy / waiting for approval) or eviction is disabled.
   */
  private async ensureCapacity(): Promise<void> {
    const limit = this.deps.config.maxConcurrentSessions;
    // Count starts that are already reserved but not yet in `live`; otherwise
    // two concurrent sends can both pass the check and overshoot the limit.
    const occupied = (): number => this.live.size + this.pendingStarts;
    let attempts = 0;
    while (occupied() > limit) {
      if (!this.deps.config.evictIdle) break;
      if (attempts >= limit || !(await this.evictIdle())) break;
      attempts += 1;
    }
    if (occupied() > limit) {
      throw new GatewayError("CONCURRENCY_LIMIT", "concurrent session limit reached", {
        limit,
        active: this.live.size,
        hint: "close idle sessions, or raise AGENT_GATEWAY_MAX_CONCURRENT_SESSIONS",
      });
    }
  }

  /**
   * Run `fn` at most once per gateway session id. Two concurrent sends for the
   * same id must share one spawn; the loser waits and then attaches.
   */
  private startOnce(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const existing = this.starts.get(sessionId);
    if (existing) return existing;
    const pending = fn().finally(() => {
      if (this.starts.get(sessionId) === pending) this.starts.delete(sessionId);
    });
    this.starts.set(sessionId, pending);
    return pending;
  }

  private async startHost(
    entry: AgentEntry,
    meta: SessionMeta,
    opts: { additionalDirectories?: string[]; loadAgentSessionId?: string },
  ): Promise<void> {
    const workspace = meta.cwd;
    const shared = this.isMultiplexed(entry);
    const launch = await resolveLaunch(entry, workspace, {
      dataRoot: this.deps.config.dataDir,
      overrides: this.deps.commandOverrides?.(),
    });
    if (shared) {
      // A shared process outlives any one workspace; the session's cwd is
      // carried by session/new instead of the process launch directory.
      launch.cwd = this.neutralCwd(entry.id);
    }

    let lease: ProcessLease;
    try {
      lease = await this.pool.acquire({
        key: this.poolKey(entry, workspace, meta.id, shared),
        agentId: entry.id,
        shared,
        launch,
        onStderr: (line) => this.deps.log.debug({ agent: entry.id, line }, "agent stderr"),
        onRouteMiss: (acpSessionId) =>
          this.deps.log.debug({ agent: entry.id, acpSessionId }, "dropped notification for unknown ACP session"),
      });
    } catch (err) {
      const gatewayError =
        err instanceof GatewayError
          ? err
          : new GatewayError("ADAPTER_START_FAILED", (err as Error).message, { stage: "spawn" });
      setAgentError(entry.id, {
        code: gatewayError.code,
        message: gatewayError.message,
        details: gatewayError.details,
      });
      throw gatewayError;
    }
    const process = lease.connection;
    const session = new AgentSession(process, {
      gatewaySessionId: meta.id,
      approval: this.deps.approval,
      onUpdate: (update) => this.handleUpdate(meta.id, update),
    });

    const startSeq = opts.loadAgentSessionId ? this.deps.bus.lastSeq(meta.id) : 0;
    const unsub = this.deps.bus.subscribe(meta.id, startSeq, (event) => this.handleEvent(meta.id, event));
    this.live.set(meta.id, {
      meta,
      process,
      session,
      lease,
      unsub,
      configOptions: [],
      lastUsedAt: Date.now(),
    });

    try {
      if (opts.loadAgentSessionId) {
        await session.load(opts.loadAgentSessionId, { cwd: workspace });
      } else {
        const opened = await session.open({
          cwd: workspace,
          additionalDirectories: opts.additionalDirectories,
        });
        meta.agentSessionId = opened.sessionId;
      }
      const liveEntry = this.live.get(meta.id);
      if (liveEntry) liveEntry.configOptions = session.configOptions;
      // Persist the model the session actually runs with; without this the
      // archive could only list models an agent supports, never the one used.
      const activeModel = currentModelOf(session.configOptions);
      if (activeModel) meta.model = activeModel;
      meta.state = "ready";
      meta.lastActivity = nowIso();
      this.deps.store.create(meta);
      clearAgentError(entry.id);
      // A live handshake (spawn + session/new or session/load) is the strongest
      // proof the agent works — beats the pessimistic npx "unknown" verdict.
      markProbedOk(entry.id);
      this.deps.models.record(entry.id, session.configOptions);
    } catch (err) {
      this.live.delete(meta.id);
      unsub();
      await session.close();
      // A failed second session on a healthy shared process must not kill it.
      await this.pool.release(lease, { cleanup: true });
      const gatewayError =
        err instanceof GatewayError
          ? err
          : new GatewayError("ADAPTER_START_FAILED", (err as Error).message, { stage: "unknown" });
      // Only blame the agent when no healthy connection is left; one bad
      // session/new on a shared process is a session error, not an agent error.
      if (!process.alive) {
        setAgentError(entry.id, {
          code: gatewayError.code,
          message: gatewayError.message,
          details: gatewayError.details,
        });
      }
      throw gatewayError;
    }
  }

  /**
   * Unified entry: resolve the caller-supplied sessionId to a live session.
   *  - unknown id  → create (agent + workspace required)
   *  - live id     → attach (params must match; ignored turn-wise)
   *  - dead id     → respawn + session/load (resumed); failure = error, never silent recreation
   */
  async resolveForSend(req: {
    sessionId: string;
    agent?: string;
    workspace?: string;
    title?: string;
    additionalDirectories?: string[];
  }): Promise<{ meta: SessionMeta; path: SessionPath }> {
    validateSessionId(req.sessionId);

    const existing = this.live.get(req.sessionId);
    if (existing) {
      // A close is in progress and will delete the live entry; attaching now
      // would race with teardown and could resurrect a dead session.
      if (existing.closing) {
        throw new GatewayError("INVALID_STATE", "session is closing; retry shortly", {
          sessionId: req.sessionId,
        });
      }
      this.assertParamsCompatible(existing.meta, req);
      return { meta: existing.meta, path: "attached" };
    }

    // Another send may already be starting this exact id; wait for it instead
    // of spawning a second process and overwriting the first live entry.
    const inFlight = this.starts.get(req.sessionId);
    if (inFlight) {
      await inFlight;
      const started = this.live.get(req.sessionId);
      if (!started) {
        throw new GatewayError("SESSION_NOT_FOUND", `session failed to start: ${req.sessionId}`, {
          sessionId: req.sessionId,
        });
      }
      this.assertParamsCompatible(started.meta, req);
      return { meta: started.meta, path: "attached" };
    }

    const stored = this.deps.store.get(req.sessionId);
    if (stored) {
      this.assertParamsCompatible(stored, req);
      const entry = this.requireEntry(stored.agentId);
      if (entry.capabilities?.loadSession === false) {
        throw new GatewayError("NOT_IMPLEMENTED", "agent does not support session/load; cannot resume", {
          agent: entry.id,
          sessionId: req.sessionId,
        });
      }
      if (!stored.agentSessionId) {
        throw new GatewayError("NOT_IMPLEMENTED", "stored session has no agent session id to resume", {
          sessionId: req.sessionId,
        });
      }
      await this.startOnce(req.sessionId, () =>
        this.withReservation(async () => {
          await this.startHost(entry, { ...stored, state: "starting" }, {
            loadAgentSessionId: stored.agentSessionId,
          });
        }),
      );
      this.deps.bus.emit(req.sessionId, {
        type: "session_resumed",
        data: { agentSessionId: stored.agentSessionId },
      });
      return { meta: this.live.get(req.sessionId)!.meta, path: "resumed" };
    }

    // unknown id → create; creation params are required here
    if (!req.agent || !req.workspace) {
      throw new GatewayError(
        "INVALID_REQUEST",
        "unknown sessionId: provide agent and workspace to create it, or use an existing session id",
        { sessionId: req.sessionId },
      );
    }
    const entry = this.requireEntry(req.agent);
    const workspace = validateWorkspace(req.workspace, this.deps.config.workspaceRoots);
    const meta: SessionMeta = {
      id: req.sessionId,
      agentId: entry.id,
      cwd: workspace,
      title: req.title?.trim() || `${entry.name} session`,
      createdAt: nowIso(),
      lastActivity: nowIso(),
      state: "starting",
      seq: 0,
    };
    await this.startOnce(req.sessionId, () =>
      this.withReservation(async () => {
        await this.startHost(entry, meta, { additionalDirectories: req.additionalDirectories });
      }),
    );
    return { meta: this.live.get(req.sessionId)!.meta, path: "created" };
  }

  /** Reserve a capacity slot for the duration of a start. */
  private async withReservation(fn: () => Promise<void>): Promise<void> {
    this.pendingStarts += 1;
    try {
      await this.ensureCapacity();
      await fn();
    } finally {
      this.pendingStarts -= 1;
    }
  }

  private assertParamsCompatible(meta: SessionMeta, req: { agent?: string; workspace?: string }): void {
    if (req.agent && req.agent !== meta.agentId) {
      throw new GatewayError("PARAM_MISMATCH", "agent does not match the existing session", {
        sessionId: meta.id,
        existing: meta.agentId,
        provided: req.agent,
      });
    }
    if (req.workspace) {
      const provided = path.resolve(req.workspace);
      if (provided !== path.resolve(meta.cwd)) {
        throw new GatewayError("PARAM_MISMATCH", "workspace does not match the existing session", {
          sessionId: meta.id,
          existing: meta.cwd,
          provided,
        });
      }
    }
  }

  beginPrompt(sessionId: string, input: string): TurnHandle {
    const live = this.live.get(sessionId);
    if (!live || live.closing) {
      throw new GatewayError("SESSION_NOT_FOUND", `session is not active: ${sessionId}`);
    }
    if (live.turnId || live.meta.state !== "ready") {
      throw new GatewayError("TURN_IN_PROGRESS", "a turn is already running in this session", {
        sessionId,
        turnId: live.turnId,
      });
    }

    const turnId = newId("t");
    const started = Date.now();
    live.lastUsedAt = started;
    live.turnId = turnId;
    this.setState(live, "busy");
    // The prompt rides along so a later replay can label each turn; the
    // transcript is append-only and this is the only place the input appears.
    this.deps.bus.emit(sessionId, {
      type: "turn_started",
      turnId,
      data: { input: input.slice(0, 500) },
    });

    // The prompt may never settle after a close/crash. `finish` makes turn
    // teardown idempotent and lets close/exit end the turn immediately, so
    // event consumers (SSE, collectors) never wait on a dead process.
    let finished = false;
    const finish = (stopReason: string): void => {
      if (finished) return;
      finished = true;
      live.finishTurn = undefined;
      this.deps.approval.cancelAll("turn-end", sessionId);
      live.turnId = undefined;
      live.session.turnId = undefined;
      if (this.live.get(sessionId) === live && !live.closing) {
        this.setState(live, "ready");
        this.deps.store.patch(sessionId, {
          state: live.meta.state,
          seq: this.deps.bus.lastSeq(sessionId),
          lastActivity: nowIso(),
        });
      }
      this.deps.bus.emit(sessionId, {
        type: "turn_finished",
        turnId,
        data: { stopReason, durationMs: Date.now() - started },
      });
    };
    live.finishTurn = finish;

    const done = (async () => {
      let stopReason = "end_turn";
      try {
        const result = await live.session.prompt(turnId, input);
        stopReason = result.stopReason;
      } catch (err) {
        const gatewayError = toGatewayError(err);
        this.deps.bus.emit(sessionId, {
          type: "error",
          turnId,
          data: { code: gatewayError.code, message: gatewayError.message, details: gatewayError.details },
        });
        stopReason = "error";
      } finally {
        finish(stopReason);
      }
    })();

    return { turnId, done };
  }

  async interrupt(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) throw new GatewayError("SESSION_NOT_FOUND", `session is not active: ${sessionId}`);
    if (!live.turnId) return;
    await live.session.cancel();
  }

  /**
   * Stop a running session, keeping its archive record.
   *
   * Detaches only this session; when the agent is multiplexed the shared
   * process stays alive for the other sessions (and the idle TTL).
   * `close()` alone is ambiguous (it deletes stored-but-idle records), so the
   * UI's "close process" action needs an explicit live-only verb.
   */
  async closeLive(sessionId: string): Promise<void> {
    if (!this.live.has(sessionId)) {
      throw new GatewayError("INVALID_STATE", "session is not running", { sessionId });
    }
    await this.close(sessionId);
  }

  async close(sessionId: string, reason: "closed" | "evicted" = "closed"): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) {
      // not live: if stored, just drop the record
      if (this.deps.store.get(sessionId)) {
        this.deps.store.delete(sessionId);
        return;
      }
      throw new GatewayError("SESSION_NOT_FOUND", `unknown session: ${sessionId}`);
    }
    live.closing = true;
    if (live.turnId) {
      try {
        await live.session.cancel();
      } catch {
        /* the agent may already be gone */
      }
      // Do not wait for the prompt to reject: the process may never answer.
      live.finishTurn?.("cancelled");
    }
    this.live.delete(sessionId);
    live.unsub();
    this.deps.approval.cancelAll("session-closed", live.meta.id);
    await live.session.close();
    // Exclusive agents dispose here; shared ones stay for the idle TTL.
    await this.pool.release(live.lease);
    this.setState(live, "closed");
    this.deps.store.patch(live.meta.id, {
      state: "closed",
      seq: this.deps.bus.lastSeq(live.meta.id),
      // Eviction is housekeeping, not user activity: keep the real last-use
      // time so the archive does not claim the session was used just now.
      ...(reason === "closed" ? { lastActivity: nowIso() } : {}),
    });
    this.deps.bus.emit(live.meta.id, { type: "session_closed", data: { reason } });
  }

  statusOf(sessionId: string): {
    sessionId: string;
    agentId: string;
    state: SessionState;
    turnId?: string;
    cwd: string;
    pendingApprovals: number;
  } | null {
    const live = this.live.get(sessionId);
    if (!live) return null;
    return {
      sessionId: live.meta.id,
      agentId: live.meta.agentId,
      state: live.meta.state,
      ...(live.turnId ? { turnId: live.turnId } : {}),
      cwd: live.meta.cwd,
      pendingApprovals: this.deps.approval.listPending(live.meta.id).length,
    };
  }

  status(): ReturnType<SessionManager["statusOf"]> {
    for (const live of this.live.values()) {
      return this.statusOf(live.meta.id);
    }
    return null;
  }

  liveIds(): string[] {
    return [...this.live.keys()];
  }

  getConfigOptions(sessionId: string): Record<string, unknown>[] {
    const live = this.live.get(sessionId);
    if (!live) throw new GatewayError("SESSION_NOT_FOUND", `session is not active: ${sessionId}`);
    return live.configOptions;
  }

  /**
   * Config options of any live session for this agent, if one exists.
   *
   * A live session is the freshest possible source of truth — and reading it
   * costs nothing, whereas probing spawns a second agent process.
   */
  /** The session's current model: live config first, then the persisted value. */
  modelOf(sessionId: string): string | undefined {
    const live = this.live.get(sessionId);
    if (live) {
      const fromLive = currentModelOf(live.configOptions);
      if (fromLive) return fromLive;
    }
    return this.deps.store.get(sessionId)?.model;
  }

  liveConfigOptionsOf(agentId: string): Record<string, unknown>[] | null {
    // Several sessions of one agent can be live; prefer the most recently
    // used, so model refresh does not read a stale workspace's options.
    let best: LiveSession | null = null;
    for (const live of this.live.values()) {
      if (live.meta.agentId !== agentId) continue;
      if (!best || live.lastUsedAt > best.lastUsedAt) best = live;
    }
    return best?.configOptions ?? null;
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<Record<string, unknown>[]> {
    const live = this.live.get(sessionId);
    if (!live) throw new GatewayError("SESSION_NOT_FOUND", `session is not active: ${sessionId}`);
    if (!live.process.alive) throw new GatewayError("SESSION_DEAD", "agent process has exited");

    const updated = await live.session.setConfigOption(configId, value);
    live.configOptions = updated;
    const activeModel = currentModelOf(updated);
    if (activeModel) this.patchMeta(sessionId, { model: activeModel });
    this.deps.bus.emit(sessionId, {
      type: "config_changed",
      turnId: live.turnId,
      data: { configId, value, configOptions: updated },
    });
    return updated;
  }

  /** Close every live session (gateway shutdown). */
  async closeAll(): Promise<void> {
    // Parallel: session/close can take up to 2s each, and the console-close
    // path only has a few seconds before the platform force-terminates us.
    await Promise.allSettled([...this.live.keys()].map((id) => this.close(id)));
    await this.pool.shutdown();
  }

  private handleUpdate(sessionId: string, update: unknown): void {
    const normalized = normalizeUpdate(update);
    if (!normalized) return;
    const live = this.live.get(sessionId);
    this.deps.bus.emit(sessionId, {
      type: normalized.type,
      data: normalized.data,
      turnId: live?.turnId,
    });
  }

  private handleEvent(sessionId: string, event: GatewayEvent): void {
    const live = this.live.get(sessionId);
    if (!live) return;
    live.lastUsedAt = Date.now();
    if (event.type === "permission_request") {
      this.setState(live, "waiting_approval");
    } else if (event.type === "permission_resolved" && live.meta.state === "waiting_approval") {
      this.setState(live, "busy");
    }
  }

  /**
   * A shared process can host many sessions: one crash must close every
   * session bound to it, with one decoded exit summary and one agent-level
   * error, rather than a separate teardown per session.
   */
  private handleProcessExit(info: ProcessExitInfo): void {
    const exit = describeExit(info.code, info.signal);
    for (const session of info.sessions) {
      const sessionId = session.gatewaySessionId;
      const live = this.live.get(sessionId);
      if (!live) continue;
      live.closing = true;
      // A crash must terminate the turn even if the prompt promise never settles.
      live.finishTurn?.("error");
      this.live.delete(sessionId);
      live.unsub();
      this.deps.approval.cancelAll("agent-exit", sessionId);
      this.deps.store.patch(sessionId, {
        state: "dead",
        seq: this.deps.bus.lastSeq(sessionId),
        lastActivity: nowIso(),
      });
      this.deps.bus.emit(sessionId, {
        type: "session_closed",
        data: {
          exitCode: info.code,
          exitHex: exit.hex,
          exitKind: exit.kind,
          signal: info.signal,
          stderrTail: info.stderrTail,
        },
      });
    }

    if (info.sessions.length === 0) return;
    const affected = info.sessions.length;
    setAgentError(info.agentId, {
      code: "AGENT_ERROR",
      message:
        affected > 1
          ? `agent exited: ${exit.summary} (${affected} sessions affected)`
          : `agent exited: ${exit.summary}`,
      details: {
        exitCode: info.code,
        exitHex: exit.hex,
        exitKind: exit.kind,
        signal: info.signal,
        stderrTail: info.stderrTail,
        affectedSessions: affected,
      },
    });
  }

  private setState(live: LiveSession, next: SessionState): void {
    live.meta.state = next;
  }
}
