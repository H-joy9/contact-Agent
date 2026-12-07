import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { createContext, type AppContext } from "../src/app.js";
import { killTreeByPid } from "../src/agents/pids.js";
import type { Config } from "../src/config.js";
import { buildServer } from "../src/http/server.js";
import { createLogger } from "../src/logger.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-pool-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-pool-ws-"));

function makeConfig(
  dataDir: string,
  opts: { multiplex: "auto" | "on" | "off"; agentIdleMs?: number },
): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    token: undefined,
    dataDir,
    workspaceRoots: [],
    approvalTimeoutMs: 10_000,
    defaultApproval: "ask",
    startTimeoutMs: 20_000,
    maxConcurrentSessions: 8,
    evictIdle: true,
    multiplex: opts.multiplex,
    poolByWorkspace: false,
    agentIdleMs: opts.agentIdleMs ?? 600_000,
    maxAgentProcesses: 8,
    allowProbe: false,
    maxBufferEvents: 10_000,
    maxBufferBytes: 8 * 1024 * 1024,
    agentPathOverrides: {},
    logLevel: "silent",
    catalogPath: undefined,
    webRoot: path.join(root, "web-not-built"),
  };
}

interface CallResult<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(base: string, pathname: string, init?: RequestInit): Promise<CallResult<T>> {
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body: body as T };
}

function chat(base: string, sessionId: string, content: string, targetWorkspace = workspace) {
  return call<Record<string, any>>(base, "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: "mock",
      sessionId,
      agentWorkspace: targetWorkspace,
      messages: [{ role: "user", content }],
      agentApproval: "allow_once",
    }),
  });
}

function pidRecords(dataDir: string): { pid: number }[] {
  const file = path.join(dataDir, "agents.pids.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { pid: number }[]) : [];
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

const servers: FastifyInstance[] = [];
const contexts: AppContext[] = [];

async function startServer(config: Config): Promise<{ ctx: AppContext; base: string }> {
  const ctx = createContext(config, createLogger("silent"));
  const server = await buildServer(ctx);
  const base = await server.listen({ port: 0, host: "127.0.0.1" });
  contexts.push(ctx);
  servers.push(server);
  return { ctx, base };
}

after(async () => {
  for (const ctx of contexts) {
    try {
      await ctx.manager.closeAll();
    } catch {
      /* ignore */
    }
  }
  for (const server of servers) await server.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("agent process pooling", () => {
  it("shares one process across three sessions and keeps the others alive on close", async () => {
    const dataDir = path.join(root, "shared");
    const { ctx, base } = await startServer(makeConfig(dataDir, { multiplex: "auto" }));

    const ids = ["pool-share-1", "pool-share-2", "pool-share-3"];
    const results = await Promise.all(ids.map((id) => chat(base, id, "hello")));
    for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));

    assert.equal(ctx.manager.liveIds().length, 3);
    assert.equal(ctx.manager.processCount, 1);
    assert.equal(pidRecords(dataDir).length, 1);

    await call(base, `/v1/sessions/${ids[0]}`, { method: "DELETE" });
    assert.deepEqual(ctx.manager.liveIds().sort(), [ids[1], ids[2]]);
    assert.equal(ctx.manager.processCount, 1);

    const again = await chat(base, ids[1], "still here");
    assert.equal(again.status, 200, JSON.stringify(again.body));
  });

  it("does not kill a healthy shared process when one session/new fails", async () => {
    const dataDir = path.join(root, "partial-failure");
    const { ctx, base } = await startServer(makeConfig(dataDir, { multiplex: "auto" }));

    const good = await chat(base, "pool-good-1", "hello");
    assert.equal(good.status, 200);

    const failingWorkspace = path.join(workspace, "mock-new-fail");
    mkdirSync(failingWorkspace, { recursive: true });
    const failed = await chat(base, "pool-bad-1", "nope", failingWorkspace);
    assert.notEqual(failed.status, 200);

    assert.deepEqual(ctx.manager.liveIds(), ["pool-good-1"]);
    assert.equal(ctx.manager.processCount, 1);
    assert.equal(ctx.manager.statusOf("pool-good-1")?.state, "ready");

    // One bad session must not mark the whole agent as broken.
    const mock = ctx.discover({ refresh: true }).find((agent) => agent.id === "mock");
    assert.equal(mock?.lastError, null);

    const afterFailure = await chat(base, "pool-good-1", "still works");
    assert.equal(afterFailure.status, 200);
  });

  it("reaps a shared process after the idle TTL", async () => {
    const dataDir = path.join(root, "idle");
    const { ctx, base } = await startServer(
      makeConfig(dataDir, { multiplex: "auto", agentIdleMs: 500 }),
    );

    const created = await chat(base, "pool-idle-1", "hello");
    assert.equal(created.status, 200);
    assert.equal(ctx.manager.processCount, 1);

    await call(base, "/v1/sessions/pool-idle-1", { method: "DELETE" });
    assert.equal(ctx.manager.processCount, 1, "idle process survives until the TTL");

    await waitFor(() => ctx.manager.processCount === 0, 4_000);
    assert.equal(pidRecords(dataDir).length, 0);
  });

  it("closes every session bound to a crashed process and settles in-flight turns", async () => {
    const dataDir = path.join(root, "crash");
    const { ctx, base } = await startServer(makeConfig(dataDir, { multiplex: "auto" }));

    await chat(base, "pool-crash-1", "hello");
    await chat(base, "pool-crash-2", "hello");
    assert.equal(ctx.manager.processCount, 1);

    // Park a turn on an approval, then kill the shared process underneath it.
    const handle = ctx.manager.beginPrompt("pool-crash-1", "park on approval");
    await waitFor(() => ctx.manager.statusOf("pool-crash-1")?.state === "waiting_approval");

    const pid = pidRecords(dataDir)[0]?.pid;
    assert.ok(pid, "shared process pid must be recorded");
    killTreeByPid(pid);

    await Promise.race([
      handle.done,
      sleep(3_000).then(() => {
        throw new Error("in-flight turn did not settle after the process died");
      }),
    ]);

    await waitFor(() => ctx.manager.processCount === 0);
    assert.equal(ctx.store.get("pool-crash-1")?.state, "dead");
    assert.equal(ctx.store.get("pool-crash-2")?.state, "dead");
    assert.equal(pidRecords(dataDir).length, 0);

    for (const id of ["pool-crash-1", "pool-crash-2"]) {
      const closed = ctx.bus.history(id).some((event) => event.type === "session_closed");
      assert.ok(closed, `${id} must receive session_closed`);
    }

    // A dead session resumes on a fresh process, starting with a clean pool.
    const resumed = await chat(base, "pool-crash-1", "back again");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(ctx.manager.processCount, 1);
  });

  it("keeps one process per session when multiplexing is off", async () => {
    const dataDir = path.join(root, "off");
    const { ctx, base } = await startServer(makeConfig(dataDir, { multiplex: "off" }));

    const results = await Promise.all([
      chat(base, "pool-off-1", "hello"),
      chat(base, "pool-off-2", "hello"),
    ]);
    for (const result of results) assert.equal(result.status, 200);

    assert.equal(ctx.manager.processCount, 2);
    assert.equal(pidRecords(dataDir).length, 2);
  });
});
