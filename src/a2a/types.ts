/** Minimal A2A (Agent2Agent) wire types — v1.0 state names. */

export type TaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_FAILED";

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_FAILED",
]);

export type A2APart =
  | { kind: "text"; text: string; metadata?: Record<string, unknown> }
  | { kind: "data"; data: Record<string, unknown>; metadata?: Record<string, unknown> };

export interface A2AMessage {
  kind: "message";
  messageId: string;
  role: "user" | "agent";
  parts: A2APart[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2AArtifact {
  artifactId: string;
  name?: string;
  parts: A2APart[];
  metadata?: Record<string, unknown>;
}

export interface A2AStatus {
  state: TaskState;
  timestamp: string;
  message?: A2AMessage;
}

export interface A2ATask {
  kind: "task";
  id: string;
  contextId: string;
  status: A2AStatus;
  artifacts?: A2AArtifact[];
  metadata?: Record<string, unknown>;
  history?: A2AMessage[];
}

export interface A2AStatusUpdateEvent {
  kind: "status-update";
  taskId: string;
  contextId: string;
  status: A2AStatus;
  final: boolean;
  metadata?: Record<string, unknown>;
}

export interface A2AArtifactUpdateEvent {
  kind: "artifact-update";
  taskId: string;
  contextId: string;
  artifact: A2AArtifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

export type A2AEvent = A2AStatusUpdateEvent | A2AArtifactUpdateEvent;

export interface A2ASendParams {
  message: A2AMessage;
  configuration?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface A2ATaskQueryParams {
  id: string;
  historyLength?: number;
}

export interface A2ATaskIdParams {
  id: string;
}

export interface A2AListParams {
  contextId?: string;
  pageSize?: number;
  pageToken?: string;
}

export interface A2AListResult {
  tasks: A2ATask[];
  nextPageToken?: string;
}

export const A2A_METHODS = {
  send: "message/send",
  stream: "message/stream",
  get: "tasks/get",
  list: "tasks/list",
  cancel: "tasks/cancel",
  resubscribe: "tasks/resubscribe",
} as const;

export const JSON_RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotificationNotSupported: -32003,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
} as const;

export class A2AError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "A2AError";
  }
}
