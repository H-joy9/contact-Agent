import { newId } from "../util/id.js";
import { nowIso } from "../util/time.js";
import type {
  A2AArtifact,
  A2AArtifactUpdateEvent,
  A2AMessage,
  A2AStatusUpdateEvent,
  TaskState,
} from "./types.js";

export function agentMessage(text: string, extra?: Partial<A2AMessage>): A2AMessage {
  return {
    kind: "message",
    messageId: newId("msg"),
    role: "agent",
    parts: [{ kind: "text", text }],
    ...extra,
  };
}

export function statusEvent(
  taskId: string,
  contextId: string,
  state: TaskState,
  options: { final?: boolean; message?: A2AMessage; metadata?: Record<string, unknown> } = {},
): A2AStatusUpdateEvent {
  return {
    kind: "status-update",
    taskId,
    contextId,
    status: {
      state,
      timestamp: nowIso(),
      ...(options.message ? { message: options.message } : {}),
    },
    final: options.final ?? false,
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
}

export function textArtifact(
  taskId: string,
  text: string,
  options: { name?: string } = {},
): A2AArtifact {
  return {
    artifactId: `artifact-${taskId}-text`,
    name: options.name ?? "response",
    parts: [{ kind: "text", text }],
  };
}

export function artifactEvent(
  taskId: string,
  contextId: string,
  artifact: A2AArtifact,
  options: { append?: boolean; lastChunk?: boolean } = {},
): A2AArtifactUpdateEvent {
  return {
    kind: "artifact-update",
    taskId,
    contextId,
    artifact,
    append: options.append ?? false,
    lastChunk: options.lastChunk ?? false,
  };
}

/** `input-required` payload for a pending tool approval. */
export function approvalRequestMessage(input: {
  approvalId: string;
  turnId?: string;
  toolCall: unknown;
  options: unknown;
  expiresAt: string;
}): A2AMessage {
  const options = Array.isArray(input.options) ? input.options : [];
  const toolCall = (input.toolCall ?? {}) as Record<string, unknown>;
  return {
    kind: "message",
    messageId: newId("msg"),
    role: "agent",
    parts: [
      {
        kind: "text",
        text: `需要确认：${String(toolCall.title ?? toolCall.toolCallId ?? "工具调用")}`,
      },
      {
        kind: "data",
        data: {
          type: "approval_request",
          approvalId: input.approvalId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          toolCall: input.toolCall ?? null,
          options: options.map((option) => {
            const record = option as { optionId?: unknown; name?: unknown; kind?: unknown };
            return {
              optionId: String(record.optionId ?? ""),
              name: String(record.name ?? ""),
              kind: String(record.kind ?? ""),
            };
          }),
          expiresAt: input.expiresAt,
        },
      },
    ],
  };
}

/** Extracts an `approval_response` data part, if the incoming message carries one. */
export function approvalResponseOf(message: A2AMessage): { approvalId: string; optionId: string } | null {
  for (const part of message.parts ?? []) {
    if (part.kind !== "data") continue;
    const data = part.data ?? {};
    if (data.type !== "approval_response") continue;
    const approvalId = String(data.approvalId ?? "");
    const optionId = String(data.optionId ?? "cancelled");
    if (approvalId) return { approvalId, optionId };
  }
  return null;
}

export function textOfMessage(message: A2AMessage): string {
  return (message.parts ?? [])
    .map((part) => (part.kind === "text" ? part.text : ""))
    .join("")
    .trim();
}
