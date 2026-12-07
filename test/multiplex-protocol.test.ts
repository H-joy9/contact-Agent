import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { loadCatalog } from "../src/agents/catalog.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { AgentConnection, AgentSession } from "../src/core/acp-host.js";
import type { ApprovalBroker } from "../src/core/approval-broker.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-multiplex-proto-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-multiplex-proto-ws-"));

after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

function fakeApproval(seen: string[]): ApprovalBroker {
  return {
    request: async (sessionId: string) => {
      seen.push(sessionId);
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    },
    cancelAll: () => undefined,
    listPending: () => [],
  } as unknown as ApprovalBroker;
}

function textOf(updates: unknown[]): string {
  return updates
    .map((raw) => raw as { sessionUpdate?: string; content?: { text?: string } })
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => update.content?.text ?? "")
    .join("");
}

describe("AgentConnection multiplexing", () => {
  it("serves two ACP sessions on one process with isolated updates and models", async () => {
    const entry = loadCatalog().find((candidate) => candidate.id === "mock");
    assert.ok(entry, "mock catalog entry must exist");

    const launch = await resolveLaunch(entry, workspace, { dataRoot: path.join(root, "data") });
    const approvals: string[] = [];
    const conn = new AgentConnection({ launch, onExit: () => undefined });
    const updatesA: unknown[] = [];
    const updatesB: unknown[] = [];

    try {
      await conn.start(10_000);

      const a = new AgentSession(conn, {
        gatewaySessionId: "gateway-a",
        approval: fakeApproval(approvals),
        onUpdate: (update) => updatesA.push(update),
      });
      const b = new AgentSession(conn, {
        gatewaySessionId: "gateway-b",
        approval: fakeApproval(approvals),
        onUpdate: (update) => updatesB.push(update),
      });

      const openedA = await a.open({ cwd: workspace });
      const openedB = await b.open({ cwd: workspace });
      assert.notEqual(openedA.sessionId, openedB.sessionId);
      assert.equal(conn.sessionCount, 2);

      await a.setConfigOption("model", "mock-pro");
      await b.setConfigOption("model", "mock-fast");
      assert.equal((a.configOptions[0] as { currentValue?: string }).currentValue, "mock-pro");
      assert.equal((b.configOptions[0] as { currentValue?: string }).currentValue, "mock-fast");

      const [resultA, resultB] = await Promise.all([
        a.prompt("turn-a", "alpha"),
        b.prompt("turn-b", "beta"),
      ]);
      assert.equal(resultA.stopReason, "end_turn");
      assert.equal(resultB.stopReason, "end_turn");

      const textA = textOf(updatesA);
      const textB = textOf(updatesB);
      assert.match(textA, /alpha/);
      assert.doesNotMatch(textA, /beta/);
      assert.match(textB, /beta/);
      assert.doesNotMatch(textB, /alpha/);
      assert.deepEqual(approvals.sort(), ["gateway-a", "gateway-b"]);

      // Closing one session must not disturb the other on the same process.
      await a.close();
      assert.equal(conn.sessionCount, 1);
      const again = await b.prompt("turn-b-2", "beta-again");
      assert.equal(again.stopReason, "end_turn");
      assert.match(textOf(updatesB), /beta-again/);
    } finally {
      await conn.dispose();
    }
  });
});
