import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
} from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import type { LaunchSpec } from "../agents/types.js";
import { spawnAgent, type SpawnedAgent } from "../agents/launcher.js";
import { GatewayError } from "./errors.js";
import type { ApprovalBroker } from "./approval-broker.js";
import { withTimeout } from "../util/time.js";

export type ConnectionState = "starting" | "ready" | "draining" | "closed";

export interface AgentConnectionOptions {
  launch: LaunchSpec;
  onExit: (info: { code: number | null; signal: string | null; stderrTail: string[] }) => void;
  onStderr?: (line: string) => void;
  onSpawn?: (pid: number, command: string) => void;
  /** Diagnostics only: a notification for a session this connection cannot route. */
  onRouteMiss?: (acpSessionId: string) => void;
}

export interface AgentSessionOptions {
  /** Gateway session id, used for bus and approval routing. */
  gatewaySessionId: string;
  approval: ApprovalBroker;
  onUpdate: (update: unknown) => void;
}

export interface StartResult {
  capabilities: Record<string, unknown>;
  modes?: { currentModeId: string; availableModes: { id: string; name: string }[] } | null;
}

interface OpenSessionResponse {
  sessionId: string;
  modes?: StartResult["modes"];
  configOptions?: Record<string, unknown>[];
}

/** Max updates buffered while `session/new` / `session/load` is still in flight. */
const EARLY_UPDATE_LIMIT = 200;

/**
 * One ACP session on a (possibly shared) agent connection.
 *
 * Holds everything that is per-session: the ACP id, config options and the
 * current turn. Notifications and permission requests are routed here by
 * `AgentConnection` using `params.sessionId`.
 */
export class AgentSession {
  private acpId?: string;
  private early: unknown[] = [];
  turnId?: string;
  configOptions: Record<string, unknown>[] = [];

  constructor(
    private readonly conn: AgentConnection,
    readonly opts: AgentSessionOptions,
  ) {
    conn.registerPending(this);
  }

  get acpSessionId(): string | undefined {
    return this.acpId;
  }

  get gatewaySessionId(): string {
    return this.opts.gatewaySessionId;
  }

  get alive(): boolean {
    return this.conn.alive;
  }

  /** Called when the agent answers session/new or session/load. */
  attach(acpSessionId: string, configOptions?: Record<string, unknown>[]): void {
    this.acpId = acpSessionId;
    if (configOptions) this.configOptions = configOptions;
    this.conn.bind(this, acpSessionId);
    const pending = this.early;
    this.early = [];
    for (const update of pending) this.deliver(update);
  }

  deliver(update: unknown): void {
    this.opts.onUpdate(update);
  }

  bufferEarly(update: unknown): void {
    if (this.early.length < EARLY_UPDATE_LIMIT) this.early.push(update);
  }

  requestApproval(params: { toolCall?: unknown; options?: unknown }): Promise<unknown> {
    return this.opts.approval.request(this.opts.gatewaySessionId, this.turnId ?? "", params);
  }

  async open(opts: {
    cwd: string;
    mcpServers?: unknown[];
    additionalDirectories?: string[];
  }): Promise<OpenSessionResponse> {
    return this.conn.openSession(this, opts);
  }

  async load(
    acpSessionId: string,
    opts: { cwd: string; mcpServers?: unknown[] },
  ): Promise<void> {
    await this.conn.loadSession(this, acpSessionId, opts);
  }

  async prompt(turnId: string, text: string): Promise<{ stopReason: string }> {
    if (!this.alive || !this.acpId) throw new GatewayError("SESSION_DEAD", "no active session");
    this.turnId = turnId;
    const response = (await this.conn.request(methods.agent.session.prompt, {
      sessionId: this.acpId,
      prompt: [{ type: "text", text }],
    })) as { stopReason?: string };
    return { stopReason: response.stopReason ?? "end_turn" };
  }

  async cancel(): Promise<void> {
    if (!this.alive || !this.acpId) return;
    try {
      await this.conn.notify(methods.agent.session.cancel, { sessionId: this.acpId });
    } catch {
      /* best effort */
    }
  }

  async setConfigOption(configId: string, value: string): Promise<Record<string, unknown>[]> {
    if (!this.alive || !this.acpId) {
      throw new GatewayError("SESSION_DEAD", "no active session");
    }
    try {
      const resp = (await withTimeout(
        this.conn.request(methods.agent.session.setConfigOption, {
          sessionId: this.acpId,
          configId,
          value,
        }),
        20_000,
        "set_config_option timeout",
      )) as { configOptions?: Record<string, unknown>[] };
      this.configOptions = resp.configOptions ?? this.configOptions;
      return this.configOptions;
    } catch (err) {
      throw new GatewayError("AGENT_ERROR", `set_config_option failed: ${(err as Error).message}`, {
        configId,
      });
    }
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.alive || !this.acpId) return;
    await this.conn.request(methods.agent.session.setMode, {
      sessionId: this.acpId,
      modeId,
    });
  }

  /** Close just this ACP session; the process stays alive. */
  async close(): Promise<void> {
    await this.conn.closeSession(this);
  }
}

/**
 * One agent process and its stdio JSON-RPC connection.
 *
 * Owns process concerns only: spawn, initialize, stderr, exit, and routing of
 * session-scoped notifications/requests to the right `AgentSession`.
 */
export class AgentConnection {
  private spawned?: SpawnedAgent;
  private conn?: ClientConnection;
  private connState: ConnectionState = "starting";
  private finalized = false;
  private closing = false;
  private capabilities: Record<string, unknown> = {};

  private readonly bindings = new Map<string, AgentSession>();
  private readonly pending = new Set<AgentSession>();
  /**
   * ACP sessions we unbound without a successful `session/close`. The agent
   * may still consider them live, so a later `session/load` of the same id
   * must reattach instead of asking the agent to load an existing session.
   */
  private readonly lingering = new Set<string>();

  constructor(private readonly opts: AgentConnectionOptions) {}

  get alive(): boolean {
    return this.connState === "ready" && !!this.spawned && this.spawned.child.exitCode === null && !this.closing;
  }

  get state(): ConnectionState {
    return this.connState;
  }

  get pid(): number | undefined {
    return this.spawned?.child.pid;
  }

  get sessionCount(): number {
    return this.bindings.size;
  }

  /** Sessions bound right now; captured by the pool before teardown. */
  get sessions(): AgentSession[] {
    return [...this.bindings.values()];
  }

  get advertisedCapabilities(): Record<string, unknown> {
    return this.capabilities;
  }

  stderrTail(): string[] {
    return this.spawned?.stderrTail() ?? [];
  }

  registerPending(session: AgentSession): void {
    this.pending.add(session);
  }

  bind(session: AgentSession, acpSessionId: string): void {
    this.pending.delete(session);
    this.lingering.delete(acpSessionId);
    this.bindings.set(acpSessionId, session);
  }

  /** Route to the only session still opening; ambiguous opens are not guessed. */
  private solePending(): AgentSession | null {
    if (this.pending.size !== 1) return null;
    for (const session of this.pending) return session;
    return null;
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (!this.conn) throw new GatewayError("SESSION_DEAD", "agent connection is not open");
    return this.conn.agent.request(method as never, params as never);
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (!this.conn) return;
    await this.conn.agent.notify(method as never, params as never);
  }

  async start(timeoutMs: number): Promise<StartResult> {
    if (this.spawned || this.connState !== "starting") {
      throw new GatewayError("INVALID_STATE", "agent connection is already started");
    }
    this.spawned = spawnAgent(this.opts.launch);
    const child = this.spawned.child;
    if (child.pid) this.opts.onSpawn?.(child.pid, this.opts.launch.command);

    if (child.stderr) {
      child.stderr.on("data", (buf: Buffer) => {
        for (const line of buf.toString("utf8").split(/\r?\n/)) {
          if (line.trim()) this.opts.onStderr?.(line);
        }
      });
    }

    child.once("exit", (code, signal) => {
      // An exit we caused (close/drain) is not an agent failure.
      if (this.closing || this.connState === "draining" || this.connState === "closed") {
        this.finalize();
        return;
      }
      const stderrTail = this.stderrTail();
      this.opts.onExit({ code, signal, stderrTail });
      this.finalize();
    });

    if (!child.stdin || !child.stdout) {
      throw new GatewayError("ADAPTER_START_FAILED", "agent process has no stdio pipes", {
        stage: "spawn",
      });
    }

    const app = client({ name: "agent-gateway" })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        const p = params as { sessionId?: string; toolCall?: unknown; options?: unknown };
        const target = (p.sessionId ? this.bindings.get(p.sessionId) : undefined) ?? this.solePending();
        if (!target) {
          // Never auto-approve an unroutable request.
          return { outcome: { outcome: "cancelled" as const } };
        }
        // ApprovalBroker returns the ACP-shaped outcome; the SDK's handler
        // type is structurally narrower than our generic broker record.
        return (await target.requestApproval({ toolCall: p.toolCall, options: p.options })) as never;
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        const n = params as { sessionId?: string; update?: unknown };
        if (!n.sessionId) return;
        const target = this.bindings.get(n.sessionId);
        if (target) {
          target.deliver(n.update);
          return;
        }
        const opening = this.solePending();
        if (opening) {
          opening.bufferEarly(n.update);
          return;
        }
        this.opts.onRouteMiss?.(n.sessionId);
      })
      .onRequest("*", () => {
        throw new Error("unsupported client method");
      });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    this.conn = app.connect(stream);

    const spawnFailure = new Promise<never>((_, reject) => {
      child.once("error", (err) => reject(err));
      child.once("exit", (code, signal) =>
        reject(new Error(`agent exited before initialize (code=${code}, signal=${signal})`)),
      );
    });

    let initResponse: unknown;
    try {
      initResponse = await withTimeout(
        Promise.race([
          this.conn.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          } as never),
          spawnFailure,
        ]),
        timeoutMs,
        "agent initialize timeout",
      );
    } catch (err) {
      throw new GatewayError("ADAPTER_START_FAILED", `agent failed to initialize: ${(err as Error).message}`, {
        stage: "initialize",
        stderrTail: this.stderrTail(),
      });
    }

    this.capabilities =
      ((initResponse as { agentCapabilities?: Record<string, unknown> })?.agentCapabilities ?? {}) as Record<
        string,
        unknown
      >;
    this.connState = "ready";
    return { capabilities: this.capabilities };
  }

  async openSession(
    session: AgentSession,
    opts: { cwd: string; mcpServers?: unknown[]; additionalDirectories?: string[] },
  ): Promise<OpenSessionResponse> {
    if (!this.conn || this.connState !== "ready") {
      this.pending.delete(session);
      throw new GatewayError("SESSION_DEAD", "agent connection is not open");
    }

    const params: Record<string, unknown> = {
      cwd: opts.cwd,
      mcpServers: opts.mcpServers ?? [],
    };
    if (opts.additionalDirectories?.length) {
      params.additionalDirectories = opts.additionalDirectories;
    }

    try {
      const response = (await this.conn.agent.request(
        methods.agent.session.new,
        params as never,
      )) as OpenSessionResponse;
      // The process can die between the response and the bind; do not hand
      // back a session that no connection can serve.
      if (!this.alive) {
        this.pending.delete(session);
        throw new GatewayError("SESSION_DEAD", "agent exited while creating the session");
      }
      session.attach(response.sessionId, response.configOptions ?? []);
      return response;
    } catch (err) {
      this.pending.delete(session);
      if (err instanceof GatewayError) throw err;
      throw new GatewayError("ADAPTER_START_FAILED", `session/new failed: ${(err as Error).message}`, {
        stage: "session-new",
        stderrTail: this.stderrTail(),
      });
    }
  }

  async loadSession(
    session: AgentSession,
    acpSessionId: string,
    opts: { cwd: string; mcpServers?: unknown[] },
  ): Promise<void> {
    if (!this.conn || this.connState !== "ready") {
      this.pending.delete(session);
      throw new GatewayError("SESSION_DEAD", "agent connection is not open");
    }

    // The agent may still hold this session because close was unsupported or
    // failed. Reattach rather than sending a load the agent would reject.
    if (this.lingering.has(acpSessionId) || this.bindings.has(acpSessionId)) {
      this.lingering.delete(acpSessionId);
      session.attach(acpSessionId);
      return;
    }

    try {
      const response = (await this.conn.agent.request(methods.agent.session.load, {
        sessionId: acpSessionId,
        cwd: opts.cwd,
        mcpServers: opts.mcpServers ?? [],
      } as never)) as { configOptions?: Record<string, unknown>[] | null } | null | undefined;
      if (!this.alive) {
        this.pending.delete(session);
        throw new GatewayError("SESSION_DEAD", "agent exited while loading the session");
      }
      session.attach(acpSessionId, response?.configOptions ?? []);
    } catch (err) {
      this.pending.delete(session);
      if (err instanceof GatewayError) throw err;
      throw new GatewayError("NOT_IMPLEMENTED", `session/load failed: ${(err as Error).message}`, {
        stage: "session-load",
      });
    }
  }

  async closeSession(session: AgentSession): Promise<void> {
    this.pending.delete(session);
    const acpSessionId = session.acpSessionId;
    if (!acpSessionId) return;

    if (this.conn && this.connState !== "closed") {
      try {
        await withTimeout(
          this.conn.agent.request(methods.agent.session.close, { sessionId: acpSessionId } as never),
          2_000,
          "session/close timeout",
        );
      } catch {
        // The agent may not support session/close. Remember the id so a later
        // load on this same connection reattaches instead of failing.
        this.lingering.add(acpSessionId);
      }
    }

    if (this.bindings.get(acpSessionId) === session) this.bindings.delete(acpSessionId);
  }

  /**
   * Idempotent teardown of the stdio connection. Safe to call from the exit
   * handler, from `dispose()`, and more than once.
   */
  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    this.connState = "closed";
    this.bindings.clear();
    this.pending.clear();
    this.lingering.clear();
    try {
      this.conn?.close();
    } catch {
      /* ignore */
    }
    this.conn = undefined;
    this.spawned = undefined;
  }

  async dispose(): Promise<void> {
    if (this.connState === "draining" || this.connState === "closed") return;
    this.closing = true;
    this.connState = "draining";
    await this.spawned?.killTree();
    this.finalize();
  }
}

export async function probeAgent(
  launch: LaunchSpec,
  timeoutMs = 20_000,
): Promise<{
  ok: boolean;
  capabilities?: Record<string, unknown>;
  /** `configOptions` reported by session/new — the model list lives here. */
  configOptions?: Record<string, unknown>[];
  error?: string;
  stderrTail?: string[];
}> {
  const spawned = spawnAgent(launch);
  try {
    const app = client({ name: "agent-gateway-probe" })
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: "cancelled" as const },
      }))
      .onNotification(methods.client.session.update, () => undefined);

    const stream = ndJsonStream(
      Writable.toWeb(spawned.child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(spawned.child.stdout!) as ReadableStream<Uint8Array>,
    );
    const conn = app.connect(stream);

    const init = (await withTimeout(
      conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      } as never),
      timeoutMs,
      "probe initialize timeout",
    )) as { agentCapabilities?: Record<string, unknown> };

    const session = (await withTimeout(
      conn.agent.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: [],
      } as never),
      timeoutMs,
      "probe session/new timeout",
    )) as { configOptions?: Record<string, unknown>[] } | null | undefined;

    return {
      ok: true,
      capabilities: init.agentCapabilities ?? {},
      configOptions: session?.configOptions ?? [],
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, stderrTail: spawned.stderrTail() };
  } finally {
    await spawned.killTree();
  }
}
