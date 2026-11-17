import type { AgentEntry } from "../agents/types.js";
import { GATEWAY_EXTENSIONS } from "./extensions.js";

export interface AgentCardOptions {
  baseUrl: string;
  models: string[];
  tokenEnabled: boolean;
}

function security(options: AgentCardOptions): Record<string, unknown> {
  if (!options.tokenEnabled) return {};
  return {
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", bearerFormat: "opaque" },
    },
    security: [{ bearer: [] }],
  };
}

export function agentCard(entry: AgentEntry, options: AgentCardOptions): Record<string, unknown> {
  const kind = entry.source === "native" ? "原生 ACP" : "ACP adapter";
  return {
    protocolVersion: "1.0",
    name: entry.name,
    description: `${entry.name} 编码 Agent（${kind}），由 Agent Gateway 通过 ACP 驱动，在调用方指定的工作区内读写代码。`,
    url: `${options.baseUrl}/agents/${entry.id}/a2a`,
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: GATEWAY_EXTENSIONS,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "code",
        name: "Coding Agent",
        description: "在指定工作区内读写代码、执行命令并产出改动。写操作需要人工审批。",
        tags: ["coding", "workspace", entry.source],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        examples: ["检查这个仓库的目录结构", "修复 src/app.ts 里的类型错误"],
      },
    ],
    metadata: {
      agentId: entry.id,
      ...(options.models.length > 0 ? { models: options.models } : {}),
    },
    ...security(options),
  };
}

/** One card listing every agent as a skill, for discovery at the gateway root. */
export function aggregateCard(
  entries: AgentEntry[],
  options: Omit<AgentCardOptions, "models">,
): Record<string, unknown> {
  return {
    protocolVersion: "1.0",
    name: "Agent Gateway",
    description: "本机 Agent 网关：通过 ACP 驱动多个本地编码 Agent，并把它们暴露为 A2A 端点。",
    url: `${options.baseUrl}/agents`,
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: GATEWAY_EXTENSIONS,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      description: `${entry.name}（${entry.source === "native" ? "原生 ACP" : "ACP adapter"}）`,
      tags: ["coding", entry.source],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
    })),
    metadata: {
      agents: entries.map((entry) => ({
        id: entry.id,
        card: `${options.baseUrl}/agents/${entry.id}/.well-known/agent-card.json`,
        endpoint: `${options.baseUrl}/agents/${entry.id}/a2a`,
      })),
    },
    ...security({ ...options, models: [] }),
  };
}
