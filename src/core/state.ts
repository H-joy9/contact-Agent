import { GatewayError } from "./errors.js";
import type { SessionState } from "./types.js";

const SESSION_TRANSITIONS: Record<SessionState, SessionState[]> = {
  starting: ["ready", "dead", "closed"],
  ready: ["busy", "closed", "dead"],
  busy: ["ready", "waiting_approval", "dead", "closed"],
  waiting_approval: ["busy", "ready", "dead", "closed"],
  dead: ["closed", "starting", "ready"],
  closed: [],
};

export function canTransition(from: SessionState, to: SessionState): boolean {
  return SESSION_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: SessionState, to: SessionState): void {
  if (!canTransition(from, to)) {
    throw new GatewayError("INVALID_STATE", `invalid session transition: ${from} -> ${to}`, {
      from,
      to,
    });
  }
}
