import type { LaunchSpec } from "../agents/types.js";
import { recordPid, unrecordPid } from "../agents/pids.js";
import type { Logger } from "../logger.js";
import { AgentConnection, type AgentSession } from "./acp-host.js";
import { GatewayError } from "./errors.js";

export interface PoolAcquireInput {
  /** Shared processes use the agent id; exclusive ones use a per-session key. */
  key: string;
  agentId: string;
  shared: boolean;
  launch: LaunchSpec;
  onStderr?: (line: string) => void;
  onRouteMiss?: (acpSessionId: string) => void;
}

export interface ProcessLease {
  key: string;
  agentId: string;
  shared: boolean;
  /** True when this acquire spawned the process (false when reused). */
  createdHere: boolean;
  connection: AgentConnection;
}

export interface ProcessExitInfo {
  key: string;
  agentId: string;
  /** Sessions bound at the moment the process died. */
  sessions: AgentSession[];
  code: number | null;
  signal: string | null;
  stderrTail: string[];
}

interface PoolEntry {
  key: string;
  agentId: string;
  shared: boolean;
  connection: AgentConnection;
  lastUsedAt: number;
  disposing: boolean;
  disposed: boolean;
}

export interface AgentProcessPoolOptions {
  dataDir: string;
  startTimeoutMs: number;
  /** Reap a shared connection after this much idle time (0 = never). */
  idleMs: number;
  maxProcesses: number;
  log: Logger;
  onExit: (info: ProcessExitInfo) => void;
}

/**
 * Keeps agent processes alive across sessions.
 *
 * Shared entries are keyed by agent (or agent+workspace) and serve many ACP
 * sessions. Exclusive entries exist only for agents without multiplex support:
 * one connection per gateway session, disposed on release, so behaviour stays
 * identical to the pre-pool design.
 */
export class AgentProcessPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly starts = new Map<string, Promise<PoolEntry>>();
  private readonly sweeper?: NodeJS.Timeout;

  constructor(private readonly opts: AgentProcessPoolOptions) {
    if (opts.idleMs > 0) {
      const interval = Math.min(Math.max(Math.floor(opts.idleMs / 2), 1_000), 30_000);
      this.sweeper = setInterval(() => void this.reapIdle(), interval);
      this.sweeper.unref?.();
    }
  }

  /** Number of live agent processes (shared + exclusive). */
  get processCount(): number {
    return this.entries.size;
  }

  processCountFor(agentId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.agentId === agentId) count += 1;
    return count;
  }

  async acquire(input: PoolAcquireInput): Promise<ProcessLease> {
    const existing = this.entries.get(input.key);
    if (existing && !existing.disposing && existing.connection.state === "ready") {
      existing.lastUsedAt = Date.now();
      return this.leaseOf(existing, false);
    }

    // Join a concurrent spawn for the same pool key instead of racing it.
    const starting = this.starts.get(input.key);
    if (starting) {
      const entry = await starting;
      return this.leaseOf(entry, false);
    }

    if (input.shared) await this.ensureProcessSlot();

    const pending = this.spawn(input);
    this.starts.set(input.key, pending);
    try {
      return this.leaseOf(await pending, true);
    } finally {
      this.starts.delete(input.key);
    }
  }

  /**
   * Release a lease. Exclusive connections are always disposed; shared ones
   * stay alive for the idle TTL unless `cleanup` is set and nothing is bound.
   */
  async release(lease: ProcessLease, opts: { cleanup?: boolean } = {}): Promise<void> {
    const entry = this.entries.get(lease.key);
    if (!entry || entry.connection !== lease.connection) return;
    entry.lastUsedAt = Date.now();
    if (!entry.shared) {
      await this.disposeEntry(entry);
      return;
    }
    if (opts.cleanup && entry.connection.sessionCount === 0) {
      await this.disposeEntry(entry);
    }
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map((entry) => this.disposeEntry(entry)));
  }

  /** Dispose idle shared connections; with `force`, ignore the TTL. */
  async reapIdle(force = false): Promise<number> {
    const now = Date.now();
    const victims: PoolEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.shared || entry.disposing) continue;
      // A connection still initializing has no sessions yet but must not be
      // reaped out from under the acquire that is waiting on it.
      if (entry.connection.state === "starting") continue;
      if (entry.connection.sessionCount > 0) continue;
      if (!force) {
        if (this.opts.idleMs <= 0) continue;
        if (now - entry.lastUsedAt < this.opts.idleMs) continue;
      }
      // Mark it unavailable immediately, but keep it in `entries` until the
      // process is gone and its pid record is removed, so observers never see
      // "0 processes" while the pid file still lists one.
      entry.disposing = true;
      victims.push(entry);
    }
    await Promise.all(victims.map((entry) => this.disposeEntry(entry)));
    return victims.length;
  }

  private leaseOf(entry: PoolEntry, createdHere: boolean): ProcessLease {
    return {
      key: entry.key,
      agentId: entry.agentId,
      shared: entry.shared,
      createdHere,
      connection: entry.connection,
    };
  }

  /** Keep the shared-process count under the configured cap. */
  private async ensureProcessSlot(): Promise<void> {
    const limit = this.opts.maxProcesses;
    const sharedCount = (): number => {
      let count = 0;
      for (const entry of this.entries.values()) {
        if (entry.shared && !entry.disposing) count += 1;
      }
      return count;
    };
    if (sharedCount() < limit) return;
    await this.reapIdle(true);
    if (sharedCount() >= limit) {
      throw new GatewayError("CONCURRENCY_LIMIT", "agent process limit reached", {
        limit,
        active: sharedCount(),
        hint: "wait for idle agent processes to be reaped, or raise AGENT_GATEWAY_MAX_AGENT_PROCESSES",
      });
    }
  }

  private async spawn(input: PoolAcquireInput): Promise<PoolEntry> {
    let entry: PoolEntry;
    const connection = new AgentConnection({
      launch: input.launch,
      onStderr: input.onStderr,
      onRouteMiss: input.onRouteMiss,
      onSpawn: (pid, command) => recordPid(this.opts.dataDir, pid, command),
      onExit: (info) => {
        // The connection calls this before finalizing, so bound sessions and
        // the pid are still readable here.
        const sessions = connection.sessions;
        const pid = connection.pid;
        if (!entry.disposed) {
          entry.disposed = true;
          entry.disposing = true;
          this.entries.delete(entry.key);
          if (pid) unrecordPid(this.opts.dataDir, pid);
        }
        this.opts.onExit({
          key: entry.key,
          agentId: entry.agentId,
          sessions,
          code: info.code,
          signal: info.signal,
          stderrTail: info.stderrTail,
        });
      },
    });

    entry = {
      key: input.key,
      agentId: input.agentId,
      shared: input.shared,
      connection,
      lastUsedAt: Date.now(),
      disposing: false,
      disposed: false,
    };
    this.entries.set(input.key, entry);

    try {
      await connection.start(this.opts.startTimeoutMs);
      return entry;
    } catch (err) {
      entry.disposing = true;
      this.entries.delete(input.key);
      const pid = connection.pid;
      await connection.dispose();
      if (pid) unrecordPid(this.opts.dataDir, pid);
      this.opts.log.debug({ err, agentId: input.agentId }, "agent process failed to start");
      throw err;
    }
  }

  private async disposeEntry(entry: PoolEntry): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;
    entry.disposing = true;
    const pid = entry.connection.pid;
    await entry.connection.dispose();
    if (pid) unrecordPid(this.opts.dataDir, pid);
    this.entries.delete(entry.key);
  }
}
