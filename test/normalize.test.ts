import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeUpdate } from "../src/core/normalize.js";

describe("normalizeUpdate", () => {
  it("maps assistant text chunks", () => {
    assert.deepEqual(
      normalizeUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
      { type: "message_delta", data: { text: "hi" } },
    );
  });

  it("maps thought chunks", () => {
    assert.deepEqual(
      normalizeUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } }),
      { type: "thought_delta", data: { text: "hmm" } },
    );
  });

  it("maps tool calls and updates", () => {
    const call = normalizeUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "Edit",
      kind: "edit",
      status: "pending",
      locations: [{ path: "a.ts" }],
    });
    assert.equal(call?.type, "tool_call");
    assert.equal(call?.data.toolCallId, "tc-1");
    assert.equal(call?.data.toolKind, "edit");

    const update = normalizeUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      content: [{ type: "diff", path: "a.ts" }],
    });
    assert.equal(update?.type, "tool_call_update");
    assert.equal(update?.data.status, "completed");
  });

  it("maps plans and usage", () => {
    assert.equal(
      normalizeUpdate({ sessionUpdate: "plan", entries: [{ content: "step", status: "pending" }] })?.type,
      "plan",
    );
    assert.equal(normalizeUpdate({ sessionUpdate: "usage_update", used: 1, size: 10 })?.type, "usage");
  });

  it("ignores user echoes and unknown variants", () => {
    assert.equal(
      normalizeUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "x" } }),
      null,
    );
    assert.equal(normalizeUpdate({ sessionUpdate: "available_commands_update" }), null);
    assert.equal(normalizeUpdate(null), null);
  });
});
