import { randomUUID } from "node:crypto";

export interface CompletionMeta {
  id: string;
  created: number;
  model: string;
}

export interface CompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export function newCompletionMeta(model: string): CompletionMeta {
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    created: Math.floor(Date.now() / 1000),
    model,
  };
}

export function chunk(
  meta: CompletionMeta,
  delta: Record<string, unknown>,
  options: { finishReason?: string | null; usage?: CompletionUsage } = {},
): Record<string, unknown> {
  return {
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: options.finishReason ?? null,
      },
    ],
    ...(options.usage ? { usage: options.usage } : {}),
  };
}

export function completion(
  meta: CompletionMeta,
  input: {
    content: string;
    reasoning?: string;
    finishReason?: string;
    usage?: CompletionUsage;
  },
): Record<string, unknown> {
  return {
    id: meta.id,
    object: "chat.completion",
    created: meta.created,
    model: meta.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: input.content,
          ...(input.reasoning ? { reasoning_content: input.reasoning } : {}),
        },
        finish_reason: input.finishReason ?? "stop",
      },
    ],
    ...(input.usage ? { usage: input.usage } : {}),
  };
}

export interface OpenAiErrorBody {
  error: {
    message: string;
    type: string;
    param?: string | null;
    code?: string | null;
  };
}

export function errorBody(
  message: string,
  type: string,
  code?: string,
  param?: string,
): OpenAiErrorBody {
  return {
    error: {
      message,
      type,
      param: param ?? null,
      code: code ?? null,
    },
  };
}

/** Maps ACP usage updates onto the OpenAI usage object. */
export function usageFrom(data: Record<string, unknown>): CompletionUsage {
  const prompt = Number(data.inputTokens ?? 0) || 0;
  const completionTokens = Number(data.outputTokens ?? 0) || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completionTokens,
    total_tokens: prompt + completionTokens,
  };
}
