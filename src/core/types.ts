export type SessionState =
  | "starting"
  | "ready"
  | "busy"
  | "waiting_approval"
  | "dead"
  | "closed";

export type TurnState =
  | "queued"
  | "running"
  | "waiting_approval"
  | "finished"
  | "cancelled"
  | "failed";

export type EventType =
  | "turn_started"
  | "message_delta"
  | "thought_delta"
  | "tool_call"
  | "tool_call_update"
  | "plan"
  | "permission_request"
  | "permission_resolved"
  | "config_changed"
  | "session_resumed"
  | "session_path"
  | "usage"
  | "turn_finished"
  | "error"
  | "session_closed";

export interface GatewayEvent {
  seq: number;
  ts: string;
  turnId?: string;
  type: EventType;
  data: Record<string, unknown>;
}

/** How faithfully the agent's context was restored for the current call. */
export type ContextMode = "full" | "replayed" | "degraded";

export interface SessionMeta {
  id: string;
  agentId: string;
  cwd: string;
  agentSessionId?: string;
  /** Last model observed on this session (`configOptions.model.currentValue`). */
  model?: string;
  title: string;
  createdAt: string;
  lastActivity: string;
  state: SessionState;
  seq: number;
  settings?: Record<string, unknown>;
  seeded?: boolean;
  /** Fingerprint of the caller-supplied history this session has consumed. */
  prefixHash?: string;
  contextMode?: ContextMode;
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
  toolCall: unknown;
  options: ApprovalOption[];
  createdAt: string;
  expiresAt: string;
  state: "pending" | "resolved" | "expired";
  decision?: string | null;
}

export type PermissionResponse =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export interface NormalizedUpdate {
  type: EventType;
  data: Record<string, unknown>;
}
