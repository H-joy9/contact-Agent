import { randomUUID } from "node:crypto";
import type { AppContext } from "../app.js";
import { openTurn, type TurnHandle } from "../compat/turn.js";
import { GatewayError } from "../core/errors.js";
import type { GatewayEvent } from "../core/types.js";
import { nowIso } from "../util/time.js";
import {
  agentMessage,
  approvalRequestMessage,
  approvalResponseOf,
  artifactEvent,
  statusEvent,
  textArtifact,
  textOfMessage,
} from "./mapper.js";
import { asTask, A2ATaskStore, type TaskRecord } from "./task-store.js";
import {
  A2AError,
  JSON_RPC_ERRORS,
  TERMINAL_STATES,
  type A2AEvent,
  type A2AMessage,
  type A2ATask,
  type TaskState,
} from "./types.js";

function mapError(err: unknown): A2AError {
  if (err instanceof A2AError) return err;
  if (err instanceof GatewayError) {
    const code =
      err.code === "ADAPTER_START_FAILED" || err.code === "AGENT_ERROR"
        ? JSON_RPC_ERRORS.internalError
        : JSON_RPC_ERRORS.invalidParams;
    return new A2AError(code, err.message, { code: err.code, ...(err.details ?? {}) });
  }
  return new A2AError(JSON_RPC_ERRORS.internalError, (err as Error).message);
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((r: IteratorResult<T>) => void)[] = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** One running (or finished) A2A task backed by a gateway turn. */
class TaskRuntime {
  task: A2ATask;
  record: TaskRecord;
  finished = false;

  private readonly listeners = new Set<(event: A2AEvent) => void>();
  private readonly waiters: (() => void)[] = [];
  private readonly finishWaiters: (() => void)[] = [];
  private text = "";
  private chunks = 0;

  constructor(
    private readonly store: A2ATaskStore,
    readonly handle: TurnHandle,
    record: TaskRecord,
    private readonly onFinish: () => void,
    private readonly approvalPolicy: {
      mode: "ask" | "allow_once" | "deny";
      resolve: (approvalId: string, optionId: string | null) => void;
    } = { mode: "ask", resolve: () => undefined },
  ) {
    this.record = record;
    this.task = asTask(record);
  }

  get taskId(): string {
    return this.record.id;
  }

  get contextId(): string {
    return this.record.contextId;
  }

  subscribe(listener: (event: A2AEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(event: A2AEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        /* a broken subscriber must not break the task */
      }
    }
  }

  private signal(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  private persist(patch: Partial<TaskRecord>): void {
    const next = this.store.update(this.taskId, patch);
    if (next) {
      this.record = next;
      this.task = asTask(next);
    }
  }

  setState(state: TaskState, options: { message?: A2AMessage; final?: boolean } = {}): void {
    const isTerminal = TERMINAL_STATES.has(state);
    this.persist({ state, ...(options.message ? { statusMessage: options.message } : {}) });
    this.publish(
      statusEvent(this.taskId, this.contextId, state, {
        final: options.final ?? isTerminal,
        ...(options.message ? { message: options.message } : {}),
      }),
    );
    // Only "settled" states wake `waitUntilSettled`; intermediate WORKING
    // updates (tool calls) must not release the caller early.
    if (state !== "TASK_STATE_WORKING" && state !== "TASK_STATE_SUBMITTED") this.signal();
  }

  private finish(state: TaskState, options: { message?: A2AMessage } = {}): void {
    if (this.finished) return;
    this.finished = true;
    const artifacts = this.text ? [textArtifact(this.taskId, this.text)] : [];
    this.persist({ state, artifacts, ...(options.message ? { statusMessage: options.message } : {}) });
    this.publish(
      statusEvent(this.taskId, this.contextId, state, {
        final: true,
        ...(options.message ? { message: options.message } : {}),
      }),
    );
    this.signal();
    this.signalFinished();
    this.onFinish();
  }

  private signalFinished(): void {
    for (const waiter of this.finishWaiters.splice(0)) waiter();
  }

  fail(code: string, message: string): void {
    if (this.finished) return;
    this.finished = true;
    const artifacts = this.text ? [textArtifact(this.taskId, this.text)] : [];
    this.persist({ state: "TASK_STATE_FAILED", error: { code, message }, artifacts });
    this.publish(
      statusEvent(this.taskId, this.contextId, "TASK_STATE_FAILED", {
        final: true,
        message: agentMessage(message),
      }),
    );
    this.signal();
    this.signalFinished();
    this.onFinish();
  }

  waitUntilSettled(): Promise<void> {
    const state = this.record.state;
    if (state !== "TASK_STATE_SUBMITTED" && state !== "TASK_STATE_WORKING") return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  waitUntilFinished(): Promise<void> {
    if (this.finished) return Promise.resolve();
    return new Promise<void>((resolve) => this.finishWaiters.push(resolve));
  }

  async run(): Promise<void> {
    try {
      for await (const event of this.handle.events) this.apply(event);
    } catch (err) {
      this.fail("AGENT_ERROR", (err as Error).message);
    }
    if (!this.finished) this.fail("AGENT_ERROR", "turn ended without a terminal event");
  }

  private apply(event: GatewayEvent): void {
    switch (event.type) {
      case "message_delta": {
        const chunk = String(event.data.text ?? "");
        if (!chunk) return;
        this.text += chunk;
        this.persist({ text: this.text });
        this.publish(
          artifactEvent(this.taskId, this.contextId, textArtifact(this.taskId, chunk), {
            append: this.chunks > 0,
          }),
        );
        this.chunks += 1;
        return;
      }

      case "tool_call": {
        const title = String(event.data.title ?? event.data.toolCallId ?? "工具调用");
        this.setState("TASK_STATE_WORKING", { message: agentMessage(`正在执行：${title}`) });
        return;
      }

      case "permission_request": {
        const approvalId = String(event.data.approvalId ?? "");
        const policy = this.approvalPolicy.mode;
        // Gateway default policy (same knob the OpenAI surface uses): unattended
        // callers never see INPUT_REQUIRED — the decision is made internally.
        if (policy !== "ask") {
          const options = Array.isArray(event.data.options)
            ? (event.data.options as { optionId?: unknown; kind?: unknown }[])
            : [];
          let decision: string | null = null;
          if (policy === "allow_once") {
            const allow = options.find((option) => {
              const kind = String(option.kind ?? "");
              const id = String(option.optionId ?? "");
              return kind.startsWith("allow") || id.startsWith("allow");
            });
            decision = allow ? String(allow.optionId ?? "") : null;
          }
          try {
            this.approvalPolicy.resolve(approvalId, decision);
          } catch {
            /* already resolved or expired */
          }
          this.setState("TASK_STATE_WORKING", {
            message: agentMessage(policy === "allow_once" ? "已按默认策略自动批准。" : "已按默认策略自动拒绝。"),
          });
          return;
        }
        const message = approvalRequestMessage({
          approvalId,
          turnId: event.turnId,
          toolCall: event.data.toolCall ?? null,
          options: event.data.options ?? [],
          expiresAt: String(event.data.expiresAt ?? ""),
        });
        this.setState("TASK_STATE_INPUT_REQUIRED", { message, final: false });
        return;
      }

      case "permission_resolved": {
        if (this.record.state === "TASK_STATE_INPUT_REQUIRED") {
          this.setState("TASK_STATE_WORKING", { message: agentMessage("已确认，继续执行。") });
        }
        return;
      }

      case "turn_finished": {
        const stopReason = String(event.data.stopReason ?? "end_turn");
        if (stopReason === "cancelled") this.finish("TASK_STATE_CANCELED");
        else if (stopReason === "error") this.fail("AGENT_ERROR", "agent reported an error");
        else this.finish("TASK_STATE_COMPLETED");
        return;
      }

      case "error": {
        this.fail(String(event.data.code ?? "AGENT_ERROR"), String(event.data.message ?? "agent error"));
        return;
      }

      default:
        return;
    }
  }
}

export class A2AExecutor {
  private readonly runtimes = new Map<string, TaskRuntime>();

  constructor(
    private readonly ctx: AppContext,
    private readonly store: A2ATaskStore,
  ) {}

  private workspaceFor(agentId: string, message: A2AMessage): string | undefined {
    const metadata = (message.metadata ?? {}) as Record<string, unknown>;
    const fromMessage = metadata.workspace;
    if (typeof fromMessage === "string" && fromMessage.trim()) return fromMessage;
    const roots = this.ctx.config.workspaceRoots;
    return roots[0] ?? process.cwd();
  }

  private async createRuntime(agentId: string, message: A2AMessage): Promise<TaskRuntime> {
    const input = textOfMessage(message);
    if (!input) {
      throw new A2AError(JSON_RPC_ERRORS.invalidParams, "message must contain a text part");
    }

    // A2A has no standard model field — the model is an agent-internal detail.
    // Callers select one through the documented gateway extension
    // `message.metadata.model`; absent means "the agent's own default".
    const metadata = (message.metadata ?? {}) as Record<string, unknown>;
    const requestedModel =
      typeof metadata.model === "string" && metadata.model.trim() ? metadata.model.trim() : undefined;

    const contextId =
      typeof message.contextId === "string" && message.contextId.trim()
        ? message.contextId.trim()
        : `ctx-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const taskId = `task-${randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const record = this.store.create({
      id: taskId,
      contextId,
      agentId,
      state: "TASK_STATE_SUBMITTED",
    });

    const known = this.ctx.manager.getMeta(contextId) !== null;
    let handle: TurnHandle;
    try {
      handle = await openTurn(this.ctx, {
        sessionId: contextId,
        agent: agentId,
        workspace: known ? undefined : this.workspaceFor(agentId, message),
        title: `A2A · ${agentId}`,
        input,
        model: requestedModel,
      });
    } catch (err) {
      this.store.update(taskId, {
        state: "TASK_STATE_FAILED",
        error: { code: "A2A_ERROR", message: (err as Error).message },
      });
      throw mapError(err);
    }

    const runtime = new TaskRuntime(
      this.store,
      handle,
      this.store.get(taskId)!,
      () => {
        this.runtimes.delete(taskId);
      },
      {
        mode: this.ctx.settings.get().defaultApproval,
        resolve: (approvalId, optionId) => this.ctx.approval.resolve(approvalId, optionId),
      },
    );
    this.runtimes.set(taskId, runtime);
    runtime.setState("TASK_STATE_WORKING");
    return runtime;
  }

  private async resolveApproval(
    message: A2AMessage,
    approvalId: string,
    optionId: string,
  ): Promise<A2ATask> {
    const pending = this.ctx.approval.listPending().find((item) => item.id === approvalId);
    try {
      this.ctx.approval.resolve(approvalId, optionId === "cancelled" ? null : optionId);
    } catch (err) {
      throw mapError(err);
    }

    const runtime =
      (message.taskId ? this.runtimes.get(message.taskId) : undefined) ??
      (pending ? [...this.runtimes.values()].find((item) => item.contextId === pending.sessionId) : undefined);

    if (runtime) {
      runtime.setState("TASK_STATE_WORKING", { message: agentMessage("已确认，继续执行。") });
      return runtime.task;
    }

    if (message.taskId) {
      const task = this.store.toTask(message.taskId);
      if (task) return task;
    }
    throw new A2AError(JSON_RPC_ERRORS.taskNotFound, "unknown task for this approval");
  }

  async send(agentId: string, message: A2AMessage): Promise<A2ATask> {
    const approval = approvalResponseOf(message);
    if (approval) return this.resolveApproval(message, approval.approvalId, approval.optionId);

    const runtime = await this.createRuntime(agentId, message);
    void runtime.run();
    await runtime.waitUntilSettled();
    return runtime.task;
  }

  async *stream(agentId: string, message: A2AMessage): AsyncGenerator<A2ATask | A2AEvent> {
    const approval = approvalResponseOf(message);
    if (approval) {
      yield await this.resolveApproval(message, approval.approvalId, approval.optionId);
      return;
    }

    const runtime = await this.createRuntime(agentId, message);
    const queue = new AsyncQueue<A2AEvent>();
    const unsubscribe = runtime.subscribe((event) => queue.push(event));
    void runtime.run();

    yield runtime.task;
    try {
      for await (const event of queue) {
        yield event;
        if (event.kind === "status-update" && event.final) break;
      }
    } finally {
      unsubscribe();
      queue.end();
    }
  }

  get(taskId: string): A2ATask {
    const runtime = this.runtimes.get(taskId);
    if (runtime) return runtime.task;
    const task = this.store.toTask(taskId);
    if (!task) throw new A2AError(JSON_RPC_ERRORS.taskNotFound, `unknown task: ${taskId}`);
    return task;
  }

  listTasks(params: { contextId?: string; pageSize?: number; pageToken?: string }): {
    tasks: A2ATask[];
    nextPageToken?: string;
  } {
    return this.store.page({
      ...(params.contextId ? { contextId: params.contextId } : {}),
      ...(params.pageSize !== undefined ? { pageSize: params.pageSize } : {}),
      ...(params.pageToken ? { pageToken: params.pageToken } : {}),
    });
  }

  async cancel(taskId: string): Promise<A2ATask> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      const record = this.store.get(taskId);
      if (!record) throw new A2AError(JSON_RPC_ERRORS.taskNotFound, `unknown task: ${taskId}`);
      if (TERMINAL_STATES.has(record.state)) {
        throw new A2AError(JSON_RPC_ERRORS.taskNotCancelable, "task already finished");
      }
      this.store.update(taskId, { state: "TASK_STATE_CANCELED" });
      return asTask(this.store.get(taskId)!);
    }

    await this.ctx.manager.interrupt(runtime.contextId);
    await runtime.waitUntilFinished();
    return runtime.task;
  }

  async *resubscribe(taskId: string): AsyncGenerator<A2ATask | A2AEvent> {
    const runtime = this.runtimes.get(taskId);
    if (!runtime) {
      yield this.get(taskId);
      return;
    }
    if (runtime.finished) {
      yield runtime.task;
      return;
    }

    const queue = new AsyncQueue<A2AEvent>();
    const unsubscribe = runtime.subscribe((event) => queue.push(event));
    yield runtime.task;
    try {
      for await (const event of queue) {
        yield event;
        if (event.kind === "status-update" && event.final) break;
      }
    } finally {
      unsubscribe();
      queue.end();
    }
  }

  /** Test/debug helper: number of live runtimes. */
  get activeCount(): number {
    return this.runtimes.size;
  }

  now(): string {
    return nowIso();
  }
}
