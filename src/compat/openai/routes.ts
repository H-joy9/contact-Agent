import { randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../app.js";
import { GatewayError } from "../../core/errors.js";
import type { ContextMode } from "../../core/types.js";
import { nowIso } from "../../util/time.js";
import { openTurn, type TurnHandle } from "../turn.js";
import {
  buildPrompt,
  fingerprint,
  lastUserMessage,
  normalizeMessages,
  type NormalizedMessage,
} from "./history.js";
import {
  chunk,
  completion,
  errorBody,
  newCompletionMeta,
  usageFrom,
  type CompletionUsage,
} from "./mapper.js";
import { chatRequestSchema } from "./schema.js";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;

class OpenAiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
    readonly code?: string,
    readonly param?: string,
  ) {
    super(message);
    this.name = "OpenAiError";
  }
}

function fail(
  status: number,
  type: string,
  message: string,
  code?: string,
  param?: string,
): never {
  throw new OpenAiError(status, type, message, code, param);
}

function headerOf(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() ? first.trim() : undefined;
}

function mapGatewayError(err: unknown): OpenAiError {
  if (err instanceof OpenAiError) return err;
  if (err instanceof GatewayError) {
    switch (err.code) {
      case "CONCURRENCY_LIMIT":
        return new OpenAiError(429, "rate_limit_error", err.message, "concurrency_limit");
      case "TURN_IN_PROGRESS":
      case "PARAM_MISMATCH":
      case "SESSION_BUSY":
        return new OpenAiError(409, "conflict_error", err.message, err.code.toLowerCase());
      case "AGENT_NOT_FOUND":
      case "SESSION_NOT_FOUND":
        return new OpenAiError(400, "invalid_request_error", err.message, err.code.toLowerCase());
      case "INVALID_WORKSPACE":
      case "INVALID_REQUEST":
        return new OpenAiError(400, "invalid_request_error", err.message, err.code.toLowerCase());
      case "UNAUTHORIZED":
        return new OpenAiError(401, "authentication_error", err.message, "unauthorized");
      case "FORBIDDEN":
        return new OpenAiError(403, "permission_error", err.message, "forbidden");
      case "NOT_IMPLEMENTED":
        return new OpenAiError(400, "invalid_request_error", err.message, "not_implemented");
      default:
        return new OpenAiError(502, "server_error", err.message, err.code.toLowerCase());
    }
  }
  return new OpenAiError(500, "server_error", (err as Error).message, "internal_error");
}

function sendError(reply: { status: (code: number) => { send: (body: unknown) => unknown } }, err: unknown): unknown {
  const mapped = mapGatewayError(err);
  return reply.status(mapped.status).send(errorBody(mapped.message, mapped.type, mapped.code, mapped.param));
}

interface ModelOption {
  id: string;
  values: string[];
}

function findModelOption(configOptions: Record<string, unknown>[]): ModelOption | null {
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const record = option as { id?: unknown; category?: unknown; options?: unknown };
    if (record.category !== "model" && record.id !== "model") continue;
    const values = Array.isArray(record.options)
      ? record.options
          .map((item) => {
            if (item && typeof item === "object" && "value" in item) {
              return String((item as { value?: unknown }).value ?? "");
            }
            return String(item);
          })
          .filter(Boolean)
      : [];
    return { id: String(record.id ?? "model"), values };
  }
  return null;
}

interface PreparedTurn {
  handle: TurnHandle;
  sessionId: string;
  contextMode: ContextMode;
}

export function registerOpenAiRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/v1/models", async () => ({
    object: "list",
    data: ctx.models.list().map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: model.ownedBy,
    })),
  }));

  app.post("/v1/chat/completions", async (request, reply) => {
    let body: ReturnType<typeof chatRequestSchema.parse>;
    try {
      body = chatRequestSchema.parse(request.body ?? {});
    } catch {
      return sendError(
        reply,
        new OpenAiError(400, "invalid_request_error", "invalid request body", "invalid_request", "messages"),
      );
    }

    try {
      if (body.n !== undefined && body.n > 1) {
        fail(400, "invalid_request_error", "n > 1 is not supported", "n_not_supported", "n");
      }

      const warnings: string[] = [];
      if (Array.isArray(body.tools) && body.tools.length > 0) warnings.push("tools-not-supported");

      const messages = normalizeMessages(body.messages);
      const last = messages[messages.length - 1];
      if (!last || last.role !== "user") {
        fail(400, "invalid_request_error", "the last message must have role 'user'", "invalid_messages", "messages");
      }
      const userTurn = lastUserMessage(messages);
      if (!userTurn) {
        fail(400, "invalid_request_error", "no user message found", "invalid_messages", "messages");
      }

      const agentId = body.agentId ?? headerOf(request, "x-agent-id");
      const workspace = body.agentWorkspace ?? headerOf(request, "x-agent-workspace");
      const requestedSession = body.sessionId ?? headerOf(request, "x-agent-session-id");

      let sessionId = requestedSession ?? `oai-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      if (!SESSION_ID_PATTERN.test(sessionId)) {
        fail(
          400,
          "invalid_request_error",
          "sessionId must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$",
          "invalid_session_id",
          "sessionId",
        );
      }

      const modelName = body.model && body.model !== "default" ? body.model : (agentId ?? "agent-gateway");
      const meta = newCompletionMeta(modelName);

      const prefix = fingerprint(messages.slice(0, -1));
      const existing = ctx.manager.getMeta(sessionId);

      // Explicit parameters win over history heuristics: a conflicting agent or
      // workspace is a caller error, not a reason to fork the session.
      if (existing) {
        if (agentId && agentId !== existing.agentId) {
          fail(409, "conflict_error", "agentId does not match the existing session", "param_mismatch", "agentId");
        }
        if (workspace && path.resolve(workspace) !== path.resolve(existing.cwd)) {
          fail(
            409,
            "conflict_error",
            "agentWorkspace does not match the existing session",
            "param_mismatch",
            "agentWorkspace",
          );
        }
      }

      let contextMode: ContextMode = "full";
      let prompt = buildPrompt(messages);
      let reuseSession = false;

      // When the caller's history does not match an existing session, a new
      // session is created — inheriting the agent/workspace of the old one so
      // the caller does not have to repeat them.
      let effectiveAgent = agentId;
      let effectiveWorkspace = workspace;

      if (existing) {
        // A single user message against an existing session is a plain
        // "continue" — append the turn to the live conversation. The prefixHash
        // guard only applies when the caller supplies real history (≥2
        // messages), where mixing a foreign transcript would corrupt context.
        const continueIntent = messages.length === 1;
        if (existing.prefixHash && !continueIntent && existing.prefixHash !== prefix) {
          // The caller's history is not the one this session consumed. Never mix.
          sessionId = `oai-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
          contextMode = "degraded";
          effectiveAgent = agentId ?? existing.agentId;
          effectiveWorkspace = workspace ?? existing.cwd;
        } else {
          reuseSession = true;
          prompt = userTurn.content;
        }
      }

      const applyConfig = async (targetSessionId: string): Promise<void> => {
        if (body.model && body.model !== "default") {
          const options = ctx.manager.getConfigOptions(targetSessionId);
          const modelOption = findModelOption(options);
          if (!modelOption) {
            fail(
              400,
              "invalid_request_error",
              "the selected agent does not support model selection",
              "model_switch_unsupported",
              "model",
            );
          }
          if (!modelOption.values.includes(body.model)) {
            fail(
              404,
              "invalid_request_error",
              `model '${body.model}' not found`,
              "model_not_found",
              "model",
            );
          }
          await ctx.manager.setConfigOption(targetSessionId, modelOption.id, body.model);
        }

        const extra: Record<string, string> = { ...(body.agentConfig ?? {}) };
        if (body.reasoning_effort) extra.reasoning_effort = body.reasoning_effort;
        for (const [configId, value] of Object.entries(extra)) {
          const options = ctx.manager.getConfigOptions(targetSessionId);
          const known = options.some((option) => {
            const record = option as { id?: unknown; value?: unknown };
            return record.id === configId;
          });
          if (!known) {
            warnings.push(`config-ignored:${configId}`);
            continue;
          }
          await ctx.manager.setConfigOption(targetSessionId, configId, value);
        }
      };

      let handle: TurnHandle;
      try {
        handle = await openTurn(ctx, {
          sessionId,
          agent: effectiveAgent,
          workspace: reuseSession ? undefined : effectiveWorkspace,
          title: `OpenAI · ${effectiveAgent ?? "agent"}`,
          input: prompt,
          beforePrompt: applyConfig,
        });
      } catch (err) {
        const resumable =
          existing !== null &&
          err instanceof GatewayError &&
          err.code === "NOT_IMPLEMENTED";
        if (!resumable) throw err;

        sessionId = `oai-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
        contextMode = "degraded";
        prompt = buildPrompt(messages);
        handle = await openTurn(ctx, {
          sessionId,
          agent: effectiveAgent ?? existing.agentId,
          workspace: effectiveWorkspace ?? existing.cwd,
          title: `OpenAI · ${effectiveAgent ?? existing.agentId}`,
          input: prompt,
          beforePrompt: applyConfig,
        });
      }

      // Effective policy: per-request override, else the gateway default. An
  // OpenAI client has no channel to answer a permission request mid-stream,
  // so `ask` only works with an out-of-band approver (console / REST).
  const approvalMode = body.agentApproval ?? ctx.settings.get().defaultApproval;
  if (approvalMode !== "ask") {
    const from = handle.startSeq;
    ctx.bus.subscribe(sessionId, from, (event) => {
      if (event.type !== "permission_request") return;
      const approvalId = String(event.data.approvalId ?? "");
      const options = Array.isArray(event.data.options)
        ? (event.data.options as { optionId?: unknown; kind?: unknown }[])
        : [];
      let decision: string | null = null;
      if (approvalMode === "allow_once") {
        const allow = options.find((option) => {
          const kind = String(option.kind ?? "");
          const id = String(option.optionId ?? "");
          return kind.startsWith("allow") || id.startsWith("allow");
        });
        decision = allow ? String(allow.optionId ?? "") : null;
      }
      try {
        ctx.approval.resolve(approvalId, decision);
      } catch {
        /* already resolved or expired */
      }
    });
  }

      const finishTurn = (answer: string): void => {
        try {
          ctx.manager.patchMeta(sessionId, {
            prefixHash: fingerprint([...messages, { role: "assistant", content: answer }]),
            contextMode,
            lastActivity: nowIso(),
          });
        } catch {
          /* the session may have been deleted mid-turn */
        }
      };

      if (body.stream === true) {
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-agent-session-id": sessionId,
          "x-agent-session-path": handle.path,
          "x-agent-context-mode": contextMode,
          ...(warnings.length > 0 ? { "x-agent-warning": warnings.join(",") } : {}),
        });

        const send = (payload: unknown): void => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };

        res.on("close", () => handle.close());
        send(chunk(meta, { role: "assistant" }));

        let answer = "";
        let usage: CompletionUsage | undefined;
        let errorData: { code: string; message: string } | null = null;

        try {
          for await (const event of handle.events) {
            if (event.type === "message_delta") {
              const text = String(event.data.text ?? "");
              answer += text;
              if (text) send(chunk(meta, { content: text }));
            } else if (event.type === "thought_delta") {
              const text = String(event.data.text ?? "");
              if (text) send(chunk(meta, { reasoning_content: text }));
            } else if (event.type === "usage") {
              usage = usageFrom(event.data);
            } else if (event.type === "error") {
              errorData = {
                code: String(event.data.code ?? "AGENT_ERROR"),
                message: String(event.data.message ?? "agent error"),
              };
            }
          }
          await handle.done;
        } finally {
          handle.close();
        }

        if (errorData) {
          const failure = errorData as { code: string; message: string };
          send(errorBody(failure.message, "server_error", failure.code));
        } else {
          finishTurn(answer);
        }
        send(chunk(meta, {}, { finishReason: "stop", ...(usage ? { usage } : {}) }));
        if (!res.writableEnded) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      }

      // Non-streaming: buffer the turn and return one completion object.
      let answer = "";
      let thinking = "";
      let usage: CompletionUsage | undefined;
      let errorData: { code: string; message: string } | null = null;

      try {
        for await (const event of handle.events) {
          if (event.type === "message_delta") answer += String(event.data.text ?? "");
          else if (event.type === "thought_delta") thinking += String(event.data.text ?? "");
          else if (event.type === "usage") usage = usageFrom(event.data);
          else if (event.type === "error") {
            errorData = {
              code: String(event.data.code ?? "AGENT_ERROR"),
              message: String(event.data.message ?? "agent error"),
            };
          }
        }
        await handle.done;
      } finally {
        handle.close();
      }

      if (errorData) {
        const failure = errorData as { code: string; message: string };
        return sendError(reply, new OpenAiError(502, "server_error", failure.message, failure.code));
      }

      finishTurn(answer);
      reply.header("x-agent-session-id", sessionId);
      reply.header("x-agent-session-path", handle.path);
      reply.header("x-agent-context-mode", contextMode);
      if (warnings.length > 0) reply.header("x-agent-warning", warnings.join(","));
      return completion(meta, { content: answer, reasoning: thinking, usage });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}

export type { NormalizedMessage };
