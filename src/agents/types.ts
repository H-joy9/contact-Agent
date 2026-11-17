export type AgentSource = "native" | "adapter";
export type AgentStatus = "tested" | "listed";
export type LaunchKind = "bundled" | "npx" | "binary" | "path";
export type AgentState = "ready" | "not_installed" | "unsupported" | "unknown";

export interface AgentLaunch {
  kind: LaunchKind;
  bin?: string;
  package?: string;
  version?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AgentCapabilities {
  loadSession?: boolean;
  sessionList?: boolean;
  sessionFork?: boolean;
  sessionResume?: boolean;
  sessionStop?: boolean;
  setModel?: boolean;
  authMethods?: string[];
  modes?: string[];
}

export interface AgentProfile {
  name: string;
  bin: string;
  envFile?: string;
  keys?: string[];
  healthUrl?: string;
}

export interface AgentEntry {
  id: string;
  name: string;
  source: AgentSource;
  status: AgentStatus;
  detect: string[];
  launch: AgentLaunch;
  requires?: string[];
  capabilities?: AgentCapabilities;
  profiles?: AgentProfile[];
}

export interface DiscoveredAgent {
  id: string;
  name: string;
  entry: AgentEntry | null;
  integrated: boolean;
  discovered: boolean;
  state: AgentState;
  source: AgentSource | null;
  path?: string;
  version?: string;
  capabilities?: AgentCapabilities;
  lastError?: { code: string; message: string; at: string; details?: Record<string, unknown> } | null;
  lastCheckedAt: string;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}
