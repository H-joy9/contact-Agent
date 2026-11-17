import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApprovalBroker } from "../src/core/approval-broker.js";
import { GatewayError } from "../src/core/errors.js";

function setup(timeoutMs = 200) {
  const events: { sessionId: string; type: string; data: Record<string, unknown> }[] = [];
  const broker = new ApprovalBroker({
    timeoutMs,
    emit: (sessionId, type, data) => events.push({ sessionId, type, data }),
  });
  const options = [
    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];
  return { broker, events, options };
}

function pendingId(events: { type: string; data: Record<string, unknown> }[]): string {
  const event = events.find((e) => e.type === "permission_request");
  if (!event) throw new Error("no permission_request emitted");
  return String(event.data.approvalId);
}

describe("ApprovalBroker", () => {
  it("emits a request and resolves with the selected option", async () => {
    const { broker, events, options } = setup();
    const promise = broker.request("s1", "t1", { toolCall: { id: "tc" }, options });
    broker.resolve(pendingId(events), "allow_once");

    assert.deepEqual(await promise, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    assert.ok(events.some((e) => e.type === "permission_resolved"));
  });

  it("returns cancelled when the decision is cancelled", async () => {
    const { broker, events, options } = setup();
    const promise = broker.request("s1", "t1", { toolCall: {}, options });
    broker.resolve(pendingId(events), null);
    assert.deepEqual(await promise, { outcome: { outcome: "cancelled" } });
  });

  it("times out to cancelled", async () => {
    const { broker, events, options } = setup(50);
    const promise = broker.request("s1", "t1", { toolCall: {}, options });
    assert.deepEqual(await promise, { outcome: { outcome: "cancelled" } });
    const resolved = events.find((e) => e.type === "permission_resolved");
    assert.equal(resolved?.data.reason, "timeout");
  });

  it("rejects an unknown option id", () => {
    const { broker, events, options } = setup();
    void broker.request("s1", "t1", { toolCall: {}, options });
    assert.throws(() => broker.resolve(pendingId(events), "not-an-option"), GatewayError);
    broker.cancelAll("test");
  });

  it("cancels all pending approvals", async () => {
    const { broker, options } = setup();
    const a = broker.request("s1", "t1", { toolCall: {}, options });
    const b = broker.request("s1", "t2", { toolCall: {}, options });
    broker.cancelAll("shutdown");
    assert.deepEqual(await a, { outcome: { outcome: "cancelled" } });
    assert.deepEqual(await b, { outcome: { outcome: "cancelled" } });
    assert.equal(broker.listPending().length, 0);
  });
});
