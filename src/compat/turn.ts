import type { AppContext } from "../app.js";
import { GatewayError } from "../core/errors.js";
import { currentModelOf, findModelOption } from "./models.js";
import type { SessionPath } from "../core/session-manager.js";
import type { GatewayEvent, SessionMeta } from "../core/types.js";

/**
 * Protocol-agnostic turn runner.
 *
 * Every northbound adapter (OpenAI, A2A, legacy) resolves a session, starts one
 * prompt, and consumes the resulting event stream. This module owns that shape
 * so the adapters only deal with their own wire format.
 */

export interface TurnRequest {
  sessionId: string;
  agent?: string;
  workspace?: string;
  title?: string;
  additionalDirectories?: string[];
  input: string;
  /**
   * ACP model id to select before the prompt (`configOptions.model`).
   * Protocol-agnostic: OpenAI sends its `model` field, A2A sends
   * `message.metadata.model`. Omitted means "the agent's own default".
   */
  model?: string;
  /** Runs after the session is resolved and before the prompt starts. */
  beforePrompt?: (sessionId: string, meta: SessionMeta) => Promise<void>;
}

export interface TurnResult {
  sessionId: string;
  turnId: string;
  stopReason: string;
}

export interface TurnHandle {
  sessionId: string;
  agentId: string;
  path: SessionPath;
  meta: SessionMeta;
  turnId: string;
  /** Bus sequence the handle started from (useful for side subscriptions). */
  startSeq: number;
  /** Events of this turn, starting at `turn_started`. */
  events: AsyncIterable<GatewayEvent>;
  /** Resolves when `turn_finished` for this turn arrives. */
  done: Promise<TurnResult>;
  /** Stop forwarding events (does not interrupt the agent). */
  close: () => void;
}

class EventQueue implements AsyncIterable<GatewayEvent> {
  private readonly items: GatewayEvent[] = [];
  private readonly waiters: ((r: IteratorResult<GatewayEvent>) => void)[] = [];
  private ended = false;

  push(event: GatewayEvent): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.items.push(event);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<GatewayEvent> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise<IteratorResult<GatewayEvent>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/**
 * Applies a caller-selected model to the (already resolved) session.
 *
 * Failing loudly is deliberate: silently ignoring `model` would make the
 * response claim a model that never ran. This lives here rather than in each
 * adapter so OpenAI and A2A share one definition of "unsupported" vs
 * "unknown".
 */
async function applyModelOption(ctx: AppContext, sessionId: string, model: string): Promise<void> {
  const configOptions = ctx.manager.getConfigOptions(sessionId);
  // Callers repeat their model on every turn; re-applying an unchanged value
  // costs an ACP round-trip and spams the transcript with config_changed.
  if (currentModelOf(configOptions) === model) return;

  const option = findModelOption(configOptions);
  if (!option) {
    throw new GatewayError(
      "MODEL_SWITCH_UNSUPPORTED",
      "the selected agent does not support model selection",
      { model },
    );
  }
  if (!option.values.includes(model)) {
    throw new GatewayError("MODEL_NOT_FOUND", `model '${model}' not found`, { model });
  }
  await ctx.manager.setConfigOption(sessionId, option.id, model);
}

export async function openTurn(ctx: AppContext, req: TurnRequest): Promise<TurnHandle> {
  const { meta, path } = await ctx.manager.resolveForSend({
    sessionId: req.sessionId,
    agent: req.agent,
    workspace: req.workspace,
    title: req.title,
    additionalDirectories: req.additionalDirectories,
  });

  const sessionId = meta.id;
  const status = ctx.manager.statusOf(sessionId);
  if (status && status.state !== "ready") {
    throw new GatewayError("TURN_IN_PROGRESS", "a turn is already running in this session", {
      sessionId,
      turnId: status.turnId,
    });
  }

  if (req.model) await applyModelOption(ctx, sessionId, req.model);
  if (req.beforePrompt) await req.beforePrompt(sessionId, meta);

  const queue = new EventQueue();
  let resolveDone: (value: TurnResult) => void = () => {};
  const done = new Promise<TurnResult>((resolve) => {
    resolveDone = resolve;
  });

  let turnId: string | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    queue.end();
  };

  const fromSeq = ctx.bus.lastSeq(sessionId);
  const unsubscribe = ctx.bus.subscribe(sessionId, fromSeq, (event) => {
    queue.push(event);
    if (event.type === "turn_finished" && turnId !== undefined && event.turnId === turnId) {
      resolveDone({
        sessionId,
        turnId,
        stopReason: String(event.data.stopReason ?? "end_turn"),
      });
      close();
    }
  });

  try {
    turnId = ctx.manager.beginPrompt(sessionId, req.input).turnId;
  } catch (err) {
    close();
    throw err;
  }

  return {
    sessionId,
    agentId: meta.agentId,
    path,
    meta,
    turnId,
    startSeq: fromSeq,
    events: queue,
    done,
    close,
  };
}

/** Wait for a turn and return its collected text/thinking. */
export async function collectTurn(
  handle: TurnHandle,
  onEvent?: (event: GatewayEvent) => void,
): Promise<{ text: string; thinking: string; stopReason: string; usage: Record<string, unknown> }> {
  let text = "";
  let thinking = "";
  let usage: Record<string, unknown> = {};

  for await (const event of handle.events) {
    onEvent?.(event);
    if (event.type === "message_delta") text += String(event.data.text ?? "");
    else if (event.type === "thought_delta") thinking += String(event.data.text ?? "");
    else if (event.type === "usage") usage = event.data;
  }

  const result = await handle.done;
  return { text, thinking, stopReason: result.stopReason, usage };
}
