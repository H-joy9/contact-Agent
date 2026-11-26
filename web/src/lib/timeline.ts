import type { ApprovalOption, GatewayEvent } from "../types";

export type TimelineItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      id: string;
      title: string;
      toolKind: string;
      status: string;
      content?: unknown;
      locations?: unknown;
    }
  | { kind: "plan"; entries: unknown[] }
  | {
      kind: "approval";
      approvalId: string;
      toolCall: unknown;
      options: ApprovalOption[];
      expiresAt: string;
      resolved?: string;
    }
  | { kind: "turn_end"; stopReason: string; durationMs: number }
  | { kind: "config"; configId: string; value: string }
  | { kind: "error"; code: string; message: string };

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function applyEvent(items: TimelineItem[], event: GatewayEvent): TimelineItem[] {
  const data = event.data ?? {};

  switch (event.type) {
    // The gateway records the prompt on the turn marker; without this the
    // transcript showed only agent replies, never what the user asked.
    case "turn_started": {
      const text = str(data.input);
      return text ? [...items, { kind: "user", text }] : items;
    }

    case "config_changed": {
      const configId = str(data.configId);
      const value = str(data.value);
      if (!configId || !value) return items;
      return [...items, { kind: "config", configId, value }];
    }
    case "message_delta": {
      const text = str(data.text);
      if (!text) return items;
      const last = items[items.length - 1];
      if (last?.kind === "assistant") {
        return [...items.slice(0, -1), { ...last, text: last.text + text }];
      }
      return [...items, { kind: "assistant", text }];
    }

    case "thought_delta": {
      const text = str(data.text);
      if (!text) return items;
      const last = items[items.length - 1];
      if (last?.kind === "thinking") {
        return [...items.slice(0, -1), { ...last, text: last.text + text }];
      }
      return [...items, { kind: "thinking", text }];
    }

    case "tool_call": {
      const id = str(data.toolCallId);
      if (!id) return items;
      return [
        ...items,
        {
          kind: "tool",
          id,
          title: str(data.title, id),
          toolKind: str(data.toolKind, "tool"),
          status: str(data.status, "pending"),
          content: data.content,
          locations: data.locations,
        },
      ];
    }

    case "tool_call_update": {
      const id = str(data.toolCallId);
      return items.map((item) =>
        item.kind === "tool" && item.id === id
          ? {
              ...item,
              status: data.status ? str(data.status) : item.status,
              content: data.content ?? item.content,
              title: data.title ? str(data.title) : item.title,
            }
          : item,
      );
    }

    case "plan":
      return [...items, { kind: "plan", entries: Array.isArray(data.entries) ? data.entries : [] }];

    case "permission_request":
      return [
        ...items,
        {
          kind: "approval",
          approvalId: str(data.approvalId),
          toolCall: data.toolCall ?? null,
          options: Array.isArray(data.options) ? (data.options as ApprovalOption[]) : [],
          expiresAt: str(data.expiresAt),
        },
      ];

    case "permission_resolved": {
      const approvalId = str(data.approvalId);
      return items.map((item) =>
        item.kind === "approval" && item.approvalId === approvalId
          ? { ...item, resolved: str(data.decision, "cancelled") }
          : item,
      );
    }

    case "turn_finished":
      return [
        ...items,
        {
          kind: "turn_end",
          stopReason: str(data.stopReason, "end_turn"),
          durationMs: typeof data.durationMs === "number" ? data.durationMs : 0,
        },
      ];

    case "error":
      return [
        ...items,
        {
          kind: "error",
          code: str(data.code, "AGENT_ERROR"),
          message: str(data.message, "agent error"),
        },
      ];

    default:
      return items;
  }
}

export function rebuild(events: GatewayEvent[]): TimelineItem[] {
  return events.reduce<TimelineItem[]>((items, event) => applyEvent(items, event), []);
}
