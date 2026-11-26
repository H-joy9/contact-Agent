export type ErrorCode =
  | "AGENT_NOT_FOUND"
  | "AGENT_NOT_READY"
  | "SESSION_NOT_FOUND"
  | "SESSION_BUSY"
  | "SESSION_DEAD"
  | "TURN_IN_PROGRESS"
  | "CONCURRENCY_LIMIT"
  | "PARAM_MISMATCH"
  | "INVALID_WORKSPACE"
  | "INVALID_STATE"
  | "INVALID_REQUEST"
  | "MODEL_NOT_FOUND"
  | "MODEL_SWITCH_UNSUPPORTED"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_ALREADY_RESOLVED"
  | "APPROVAL_EXPIRED"
  | "AGENT_AUTH_REQUIRED"
  | "ADAPTER_START_FAILED"
  | "AGENT_ERROR"
  | "INSTALL_FAILED"
  | "NOT_IMPLEMENTED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INTERNAL";

const STATUS: Record<ErrorCode, number> = {
  AGENT_NOT_FOUND: 404,
  AGENT_NOT_READY: 409,
  SESSION_NOT_FOUND: 404,
  SESSION_BUSY: 409,
  SESSION_DEAD: 410,
  TURN_IN_PROGRESS: 409,
  CONCURRENCY_LIMIT: 429,
  PARAM_MISMATCH: 409,
  INVALID_WORKSPACE: 400,
  INVALID_STATE: 409,
  INVALID_REQUEST: 400,
  MODEL_NOT_FOUND: 404,
  MODEL_SWITCH_UNSUPPORTED: 400,
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_ALREADY_RESOLVED: 409,
  APPROVAL_EXPIRED: 410,
  AGENT_AUTH_REQUIRED: 409,
  ADAPTER_START_FAILED: 502,
  AGENT_ERROR: 502,
  INSTALL_FAILED: 502,
  NOT_IMPLEMENTED: 501,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INTERNAL: 500,
};

export class GatewayError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }

  toJSON(): { error: { code: string; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (lower.includes("authentication required") || lower.includes("not logged in")) {
    return new GatewayError("AGENT_AUTH_REQUIRED", message, { hint: "run the agent's login command in a terminal" });
  }
  return new GatewayError("INTERNAL", message);
}
