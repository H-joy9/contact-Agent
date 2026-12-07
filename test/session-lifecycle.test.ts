import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createContext } from "../src/app.js";
import type { Config } from "../src/config.js";
import { AcpHost } from "../src/core/acp-host.js";
import { ApprovalBroker } from "../src/core/approval-broker.js";
import { loadCatalog } from "../src/agents/catalog.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { createLogger } from "../src/logger.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-lifecycle-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-lifecycle-ws-"));

function makeConfig(dataDir: string): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    token: undefined,
    dataDir,
    workspaceRoots: [],
    approvalTimeoutMs: 10_000,
    defaultApproval: "ask",
    startTimeoutMs: 20_000,
    maxConcurrentSessions: 4,
    evictIdle: true,
    allowProbe: false,
    maxBufferEvents: 10_000,
    maxBufferBytes: 8 * 1024 * 1024,
    agentPathOverrides: {},
    logLevel: "silent",
    catalogPath: undefined,
    webRoot: path.join(root, "web-not-built"),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error("condition was not met before the timeout");
}

after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("session lifecycle", () => {
  it("starts one agent process for concurrent sends of the same session", async () => {
    const dataDir = path.join(root, "concurrent");
    const ctx = createContext(makeConfig(dataDir), createLogger("silent"));
    try {
      const request = { sessionId: "concurrent-send-1", agent: "mock", workspace };
      const [first, second] = await Promise.all([
        ctx.manager.resolveForSend(request),
        ctx.manager.resolveForSend(request),
      ]);

      assert.equal(ctx.manager.liveIds().length, 1);
      assert.equal(first.meta.id, second.meta.id);
      assert.ok(["created", "attached"].includes(first.path));

      const pids = JSON.parse(readFileSync(path.join(dataDir, "agents.pids.json"), "utf8")) as unknown[];
      assert.equal(pids.length, 1);
    } finally {
      await ctx.manager.closeAll();
    }
  });

  it("finishes the turn immediately when a session is closed mid-turn", async () => {
    const dataDir = path.join(root, "close-turn");
    const ctx = createContext(makeConfig(dataDir), createLogger("silent"));
    try {
      const { meta } = await ctx.manager.resolveForSend({
        sessionId: "close-mid-turn-1",
        agent: "mock",
        workspace,
      });

      const handle = ctx.manager.beginPrompt(meta.id, "wait for approval");
      await waitFor(() => ctx.manager.statusOf(meta.id)?.state === "waiting_approval");

      await ctx.manager.close(meta.id);

      const timeout = sleep(3_000).then(() => {
        throw new Error("turn did not settle after close");
      });
      await Promise.race([handle.done, timeout]);

      const finished = ctx.bus
        .history(meta.id)
        .some((event) => event.type === "turn_finished" && event.turnId === handle.turnId);
      assert.ok(finished, "turn_finished must be emitted exactly once on close");
    } finally {
      await ctx.manager.closeAll();
    }
  });

  it("treats a repeated close as a no-op", async () => {
    const catalog = loadCatalog();
    const entry = catalog.find((candidate) => candidate.id === "mock");
    assert.ok(entry, "mock catalog entry must exist");

    const dataDir = path.join(root, "idempotent");
    const launch = await resolveLaunch(entry, workspace, { dataRoot: dataDir });
    let exits = 0;
    const host = new AcpHost({
      launch,
      gatewaySessionId: "idempotent-close-1",
      approval: new ApprovalBroker({ timeoutMs: 1_000, emit: () => undefined }),
      onUpdate: () => undefined,
      onExit: () => {
        exits += 1;
      },
    });

    await host.start(10_000);
    assert.equal(host.state, "ready");

    await host.close();
    await host.close();
    assert.equal(host.state, "closed");

    // An intentional close is not an agent failure.
    await sleep(300);
    assert.equal(exits, 0);
  });
});
