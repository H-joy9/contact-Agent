import { createHash } from "node:crypto";

export interface NormalizedMessage {
  role: string;
  content: string;
}

function textOfPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (part && typeof part === "object") {
    const record = part as { text?: unknown; type?: unknown };
    if (typeof record.text === "string") return record.text;
  }
  return "";
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOfPart).join("");
  return "";
}

export function normalizeMessages(
  raw: { role: string; content?: unknown }[],
): NormalizedMessage[] {
  return raw.map((message) => ({
    role: message.role,
    content: contentText(message.content),
  }));
}

/** Stable fingerprint of a caller-supplied history prefix. */
export function fingerprint(messages: NormalizedMessage[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

/**
 * Synthesises a single prompt from a full history.
 *
 * Used when a session must be created from scratch: ACP has no standard way to
 * inject a transcript, so the history is flattened into the first turn. This is
 * the "degraded" path — tool results and approvals cannot be replayed.
 */
export function buildPrompt(messages: NormalizedMessage[]): string {
  const last = messages[messages.length - 1];
  if (!last) return "";
  if (messages.length === 1) return last.content;

  const history = messages
    .slice(0, -1)
    .map((message) => `[${message.role}] ${message.content}`)
    .join("\n");

  return [
    "以下是一段已有的对话记录（由调用方提供），请在此基础上继续回答最后一条消息：",
    "<conversation>",
    history,
    "</conversation>",
    "",
    `[${last.role}] ${last.content}`,
  ].join("\n");
}

export function lastUserMessage(messages: NormalizedMessage[]): NormalizedMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.role === "user") return message;
  }
  return null;
}
