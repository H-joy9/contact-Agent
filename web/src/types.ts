export type AgentState = "ready" | "not_installed" | "unsupported" | "unknown";

export type InstallSpec =
  | { kind: "npm"; package: string; version?: string }
  | { kind: "command"; line: string }
  | { kind: "manual"; url: string };

export interface InstallJob {
  agentId: string;
  state: "running" | "ok" | "failed";
  startedAt: string;
  finishedAt?: string;
  command: string;
  output: string;
  exitCode?: number;
  probe?: { ok: boolean; error?: string };
}

export interface AgentInfo {
  id: string;
  name: string;
  source: "native" | "adapter" | null;
  state: AgentState;
  integrated: boolean;
  discovered: boolean;
  path?: string;
  /** Where the launchable command was found. */
  resolvedVia?: "override" | "managed" | "path" | "extra" | "npx" | "bundled";
  /** Directory the command was found in. */
  resolvedDir?: string;
  version?: string;
  capabilities?: Record<string, unknown>;
  lastError?: { code: string; message: string; at: string } | null;
  lastCheckedAt: string;
  invocation?: Record<string, Invocation>;
  snippets?: Record<string, string>;
  launchPreview?: string | null;
  install?: InstallSpec | null;
  entry?: {
    launch: {
      kind: string;
      bin?: string;
      package?: string;
      version?: string;
      args?: string[];
    };
  };
}

export interface Invocation {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  response?: string;
}

/**
 * A model id observed on a live ACP session. `owned_by` is the agent id — the
 * gateway never invents models, it only reports what agents advertised.
 */
export interface ModelInfo {
  id: string;
  owned_by: string;
}

export interface GatewayEvent {
  seq: number;
  ts: string;
  turnId?: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface SessionConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: string;
  currentValue: string | boolean;
  options?: ConfigSelectOption[];
}

export interface SessionMeta {
  sessionId?: string;
  id: string;
  agentId: string;
  cwd: string;
  title?: string;
  state: string;
  createdAt: string;
  lastActivity: string;
  agentSessionId?: string;
  /** Model the session runs with; absent on records written before it was tracked. */
  model?: string;
  live?: boolean;
}

export interface ApprovalOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  turnId: string;
  toolCall: { toolCallId?: string; title?: string; kind?: string } | null;
  options: ApprovalOption[];
  createdAt: string;
  expiresAt: string;
  state: string;
}
