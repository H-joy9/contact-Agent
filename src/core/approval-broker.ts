import { GatewayError } from "./errors.js";
import type { ApprovalOption, ApprovalRecord, EventType, PermissionResponse } from "./types.js";
import { newId } from "../util/id.js";
import { nowIso } from "../util/time.js";

interface Pending {
  resolve: (response: PermissionResponse) => void;
  timer: NodeJS.Timeout;
  record: ApprovalRecord;
}

export interface ApprovalBrokerOptions {
  timeoutMs: number;
  emit: (sessionId: string, type: EventType, data: Record<string, unknown>) => void;
}

export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly opts: ApprovalBrokerOptions) {}

  request(
    sessionId: string,
    turnId: string,
    params: { toolCall?: unknown; options?: unknown },
  ): Promise<PermissionResponse> {
    const options = (Array.isArray(params.options) ? params.options : []) as ApprovalOption[];
    if (options.length === 0) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }

    const id = newId("ap");
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + this.opts.timeoutMs).toISOString();

    const record: ApprovalRecord = {
      id,
      sessionId,
      turnId,
      toolCall: params.toolCall ?? null,
      options,
      createdAt,
      expiresAt,
      state: "pending",
    };

    return new Promise<PermissionResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        record.state = "expired";
        this.opts.emit(sessionId, "permission_resolved", {
          approvalId: id,
          decision: "cancelled",
          reason: "timeout",
        });
        resolve({ outcome: { outcome: "cancelled" } });
      }, this.opts.timeoutMs);

      this.pending.set(id, { resolve, timer, record });
      this.opts.emit(sessionId, "permission_request", {
        approvalId: id,
        turnId,
        toolCall: record.toolCall,
        options,
        createdAt,
        expiresAt,
      });
    });
  }

  resolve(approvalId: string, optionId: string | null): void {
    const pending = this.pending.get(approvalId);
    if (!pending) {
      throw new GatewayError("APPROVAL_NOT_FOUND", `unknown approval: ${approvalId}`);
    }

    if (optionId !== null && !pending.record.options.some((o) => o.optionId === optionId)) {
      throw new GatewayError("INVALID_REQUEST", `invalid optionId: ${optionId}`, {
        options: pending.record.options.map((o) => o.optionId),
      });
    }

    clearTimeout(pending.timer);
    this.pending.delete(approvalId);
    pending.record.state = "resolved";
    pending.record.decision = optionId;

    this.opts.emit(pending.record.sessionId, "permission_resolved", {
      approvalId,
      decision: optionId ?? "cancelled",
    });

    pending.resolve(
      optionId === null
        ? { outcome: { outcome: "cancelled" } }
        : { outcome: { outcome: "selected", optionId } },
    );
  }

  listPending(sessionId?: string): ApprovalRecord[] {
    return [...this.pending.values()]
      .map((p) => p.record)
      .filter((r) => (sessionId ? r.sessionId === sessionId : true));
  }

  cancelAll(reason: string, sessionId?: string): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (sessionId && pending.record.sessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.record.state = "expired";
      pending.record.decision = null;
      this.opts.emit(pending.record.sessionId, "permission_resolved", {
        approvalId: id,
        decision: "cancelled",
        reason,
      });
      pending.resolve({ outcome: { outcome: "cancelled" } });
    }
  }
}
