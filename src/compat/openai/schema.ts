import { z } from "zod";

/**
 * OpenAI-compatible request schema.
 *
 * `.passthrough()` is deliberate: real clients send `temperature`, `top_p`,
 * `stop`, `seed`, `logprobs`, `response_format` and others that this gateway
 * cannot honour. Rejecting them would be a compatibility bug, so they are
 * accepted and ignored.
 */

export const contentPartSchema = z
  .object({
    type: z.string().optional(),
    text: z.string().optional(),
  })
  .passthrough();

export const chatMessageSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(contentPartSchema), z.null()]).optional(),
    name: z.string().optional(),
  })
  .passthrough();

export const chatRequestSchema = z
  .object({
    /** Standard: which model the agent should use (ACP `configOptions.model`). */
    model: z.string().optional(),
    messages: z.array(chatMessageSchema).min(1),
    stream: z.boolean().optional(),
    n: z.number().int().optional(),
    /** Standard-ish: forwarded to the agent's `reasoning_effort` config option. */
    reasoning_effort: z.string().optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),

    /** Extensions (this gateway). */
    agentId: z.string().optional(),
    sessionId: z.string().optional(),
    agentWorkspace: z.string().optional(),
    agentApproval: z.enum(["ask", "allow_once", "deny"]).optional(),
    agentConfig: z.record(z.string()).optional(),
  })
  .passthrough();

export type ChatRequest = z.infer<typeof chatRequestSchema>;
