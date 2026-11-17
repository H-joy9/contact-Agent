import type { NormalizedUpdate } from "./types.js";

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj | null {
  return value && typeof value === "object" ? (value as Obj) : null;
}

function textOf(content: unknown): string {
  if (Array.isArray(content)) return content.map(textOf).join("");
  const obj = asObj(content);
  if (!obj) return "";
  if (obj.type === "text") return String(obj.text ?? "");
  if (obj.type === "resource" || obj.type === "resource_link") {
    return String(obj.uri ?? "");
  }
  return "";
}

/**
 * Convert one ACP `session/update` payload into a gateway event.
 * Unknown variants are ignored instead of failing the turn.
 */
export function normalizeUpdate(update: unknown): NormalizedUpdate | null {
  const u = asObj(update);
  if (!u) return null;
  const kind = String(u.sessionUpdate ?? "");

  switch (kind) {
    case "agent_message_chunk":
      return { type: "message_delta", data: { text: textOf(u.content) } };

    case "agent_thought_chunk":
      return { type: "thought_delta", data: { text: textOf(u.content) } };

    case "user_message_chunk":
      return null;

    case "tool_call":
      return {
        type: "tool_call",
        data: {
          toolCallId: u.toolCallId,
          title: u.title,
          toolKind: u.kind,
          status: u.status ?? "pending",
          content: u.content ?? null,
          locations: u.locations ?? null,
          rawInput: u.rawInput ?? null,
        },
      };

    case "tool_call_update":
      return {
        type: "tool_call_update",
        data: {
          toolCallId: u.toolCallId,
          status: u.status ?? null,
          title: u.title ?? null,
          content: u.content ?? null,
          rawOutput: u.rawOutput ?? null,
        },
      };

    case "plan":
      return { type: "plan", data: { entries: u.entries ?? [] } };

    case "usage_update":
      return {
        type: "usage",
        data: {
          used: u.used ?? null,
          size: u.size ?? null,
          inputTokens: u.inputTokens ?? null,
          outputTokens: u.outputTokens ?? null,
        },
      };

    default:
      return null;
  }
}
