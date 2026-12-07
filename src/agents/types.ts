export type AgentSource = "native" | "adapter";
export type AgentStatus = "tested" | "listed";
export type LaunchKind = "bundled" | "npx" | "binary" | "path";
export type AgentState = "ready" | "not_installed" | "unsupported" | "unknown";

/** Where a launchable command was found. */
export type ResolveVia = "override" | "managed" | "path" | "npx" | "bundled";

/** How this agent can be installed on this machine, if we know a reliable way. */
export type InstallSpec =
  | { kind: "npm"; package: string; version?: string }
  | { kind: "command"; line: string }
  | { kind: "manual"; url: string };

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
  install?: InstallSpec | null;
  requires?: string[];
  capabilities?: AgentCapabilities;
  /**
   * Gateway-side capability: one process can host several ACP sessions.
   * Must be explicit — ACP `initialize` does not advertise multiplexing.
   */
  multiplex?: boolean;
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
  /** How the launchable command was resolved (override / managed / path / npx / bundled). */
  resolvedVia?: ResolveVia;
  /** Directory the command was found in — lets the UI say "from D:\tools". */
  resolvedDir?: string;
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
