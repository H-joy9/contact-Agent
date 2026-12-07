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

export interface AcpHostOptions {
  launch: LaunchSpec;
  /** Gateway session id (used for bus/approval routing, not the ACP session id). */
  gatewaySessionId: string;
  approval: ApprovalBroker;
  onUpdate: (update: unknown) => void;
  onExit: (info: { code: number | null; signal: string | null; stderrTail: string[] }) => void;
  onStderr?: (line: string) => void;
  onSpawn?: (pid: number, command: string) => void;
}

export interface StartResult {
  capabilities: Record<string, unknown>;
  modes?: { currentModeId: string; availableModes: { id: string; name: string }[] } | null;
}

export type ConnectionState = "starting" | "ready" | "draining" | "closed";

export class AcpHost {
  private spawned?: SpawnedAgent;
  private conn?: ClientConnection;
  private acpSessionId?: string;
  private turnId?: string;
  private closing = false;
  private connState: ConnectionState = "starting";
  private finalized = false;
  private configOptions: Record<string, unknown>[] = [];

  constructor(private readonly opts: AcpHostOptions) {}

  get alive(): boolean {
    return this.connState === "ready" && !!this.spawned && this.spawned.child.exitCode === null && !this.closing;
  }

  get state(): ConnectionState {
    return this.connState;
  }

  get pid(): number | undefined {
    return this.spawned?.child.pid;
  }

  get currentAcpSessionId(): string | undefined {
    return this.acpSessionId;
  }

  stderrTail(): string[] {
    return this.spawned?.stderrTail() ?? [];
  }

  async start(timeoutMs: number): Promise<StartResult> {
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
        const p = params as { toolCall?: unknown; options?: unknown };
        return this.opts.approval.request(this.opts.gatewaySessionId, this.turnId ?? "", {
          toolCall: p.toolCall,
          options: p.options,
        });
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        const n = params as { sessionId?: string; update?: unknown };
        if (!this.acpSessionId || n.sessionId === this.acpSessionId) {
          this.opts.onUpdate(n.update);
        }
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

    this.connState = "ready";
    return {
      capabilities: ((initResponse as { agentCapabilities?: Record<string, unknown> })?.agentCapabilities ?? {}) as Record<
        string,
        unknown
      >,
    };
  }

  async newSession(opts: {
    cwd: string;
    mcpServers?: unknown[];
    additionalDirectories?: string[];
  }): Promise<{
    sessionId: string;
    modes?: StartResult["modes"];
    configOptions?: Record<string, unknown>[];
  }> {
    if (!this.conn) throw new GatewayError("SESSION_DEAD", "agent connection is not open");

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
      )) as {
        sessionId: string;
        modes?: StartResult["modes"];
        configOptions?: Record<string, unknown>[];
      };
      this.acpSessionId = response.sessionId;
      this.configOptions = response.configOptions ?? [];
      return {
        sessionId: response.sessionId,
        modes: response.modes,
        configOptions: this.configOptions,
      };
    } catch (err) {
      throw new GatewayError("ADAPTER_START_FAILED", `session/new failed: ${(err as Error).message}`, {
        stage: "session-new",
        stderrTail: this.stderrTail(),
      });
    }
  }

  get currentConfigOptions(): Record<string, unknown>[] {
    return this.configOptions;
  }

  async setConfigOption(
    configId: string,
    value: string,
  ): Promise<Record<string, unknown>[]> {
    if (!this.conn || !this.acpSessionId) {
      throw new GatewayError("SESSION_DEAD", "no active session");
    }
    const params: Record<string, unknown> = {
      sessionId: this.acpSessionId,
      configId,
      value,
    };

    try {
      const resp = (await withTimeout(
        this.conn.agent.request(methods.agent.session.setConfigOption, params as never),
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

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    if (!this.conn) throw new GatewayError("SESSION_DEAD", "agent connection is not open");
    try {
      const response = (await this.conn.agent.request(methods.agent.session.load, {
        sessionId,
        cwd,
        mcpServers: [],
      } as never)) as { configOptions?: Record<string, unknown>[] | null } | null | undefined;
      this.acpSessionId = sessionId;
      // A resumed session brings its own config back, exactly like session/new.
      // Dropping it made the gateway believe the agent had no model option, so
      // every `model` on a resumed session failed with model_switch_unsupported.
      this.configOptions = response?.configOptions ?? [];
    } catch (err) {
      throw new GatewayError("NOT_IMPLEMENTED", `session/load failed: ${(err as Error).message}`, {
        stage: "session-load",
      });
    }
  }

  async prompt(turnId: string, text: string): Promise<{ stopReason: string }> {
    if (!this.conn || !this.acpSessionId) throw new GatewayError("SESSION_DEAD", "no active session");
    this.turnId = turnId;
    const response = (await this.conn.agent.request(methods.agent.session.prompt, {
      sessionId: this.acpSessionId,
      prompt: [{ type: "text", text }],
    } as never)) as { stopReason?: string };
    return { stopReason: response.stopReason ?? "end_turn" };
  }

  async cancel(): Promise<void> {
    if (!this.conn || !this.acpSessionId) return;
    try {
      await this.conn.agent.notify(methods.agent.session.cancel, {
        sessionId: this.acpSessionId,
      } as never);
    } catch {
      /* best effort */
    }
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.conn || !this.acpSessionId) return;
    await this.conn.agent.request(methods.agent.session.setMode, {
      sessionId: this.acpSessionId,
      modeId,
    } as never);
  }

  /**
   * Idempotent teardown of the stdio connection. Safe to call from the exit
   * handler, from `close()`, and more than once.
   */
  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    this.connState = "closed";
    try {
      this.conn?.close();
    } catch {
      /* ignore */
    }
    this.conn = undefined;
    this.spawned = undefined;
    this.acpSessionId = undefined;
  }

  async close(): Promise<void> {
    // A repeated close (session close racing with shutdown) must not send a
    // second session/close or re-kill the process.
    if (this.connState === "draining" || this.connState === "closed") return;
    this.closing = true;
    this.connState = "draining";
    if (this.conn && this.acpSessionId) {
      try {
        await withTimeout(
          this.conn.agent.request(methods.agent.session.close, { sessionId: this.acpSessionId } as never),
          2_000,
          "session/close timeout",
        );
      } catch {
        /* the agent may not support session/close */
      }
    }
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
