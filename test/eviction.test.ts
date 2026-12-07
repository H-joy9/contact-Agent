import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { createContext, type AppContext } from "../src/app.js";
import type { Config } from "../src/config.js";
import { buildServer } from "../src/http/server.js";
import { createLogger } from "../src/logger.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-evict-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-evict-ws-"));

function makeConfig(dataDir: string, limit: number, evictIdle: boolean): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    token: undefined,
    dataDir,
    workspaceRoots: [],
    approvalTimeoutMs: 10_000,
    defaultApproval: "ask",
    startTimeoutMs: 20_000,
    maxConcurrentSessions: limit,
    evictIdle,
    multiplex: (process.env.AGW_TEST_MULTIPLEX === "on" ? "on" : "off") as Config["multiplex"],
    poolByWorkspace: false,
    agentIdleMs: 600_000,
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

let serverA: FastifyInstance;
let ctxA: AppContext;
let baseA: string;
let serverB: FastifyInstance;
let ctxB: AppContext;
let baseB: string;

before(async () => {
  ctxA = createContext(makeConfig(path.join(root, "a"), 2, true), createLogger("silent"));
  serverA = await buildServer(ctxA);
  baseA = await serverA.listen({ port: 0, host: "127.0.0.1" });

  ctxB = createContext(makeConfig(path.join(root, "b"), 1, false), createLogger("silent"));
  serverB = await buildServer(ctxB);
  baseB = await serverB.listen({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  for (const ctx of [ctxA, ctxB]) {
    try {
      await ctx.manager.closeAll();
    } catch {
      /* ignore */
    }
  }
  await serverA.close();
  await serverB.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

interface CallResult<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  base: string,
  pathname: string,
  init?: RequestInit,
): Promise<CallResult<T>> {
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

function chat(base: string, body: Record<string, unknown>): Promise<CallResult<Record<string, any>>> {
  return call<Record<string, any>>(base, "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function message(sessionId: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    agentId: "mock",
    sessionId,
    agentWorkspace: workspace,
    messages: [{ role: "user", content }],
    agentApproval: "allow_once",
    ...extra,
  };
}

async function sessionState(base: string, id: string): Promise<{ state: string; live: boolean }> {
  const { body } = await call<{ state: string; live: boolean }>(base, `/v1/sessions/${id}`);
  return body;
}

async function closeAllLive(base: string): Promise<void> {
  const { body } = await call<{ sessions: { id: string; live: boolean }[] }>(base, "/v1/sessions");
  for (const session of body.sessions.filter((item) => item.live)) {
    await call(base, `/v1/sessions/${session.id}`, { method: "DELETE" });
  }
}

async function waitForState(base: string, id: string, state: string): Promise<void> {
  let last = "unknown";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = (await sessionState(base, id)).state;
    if (last === state) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`session ${id} never reached ${state} (last=${last})`);
}

describe("lru idle eviction", () => {
  it("closes the least-recently-used idle session when the limit is hit", async () => {
    await closeAllLive(baseA);
    assert.equal((await chat(baseA, message("evict-a-0001", "first"))).status, 200);
    assert.equal((await chat(baseA, message("evict-b-0001", "second"))).status, 200);

    // Touch A so B becomes the least recently used one.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal((await chat(baseA, message("evict-a-0001", "again"))).status, 200);

    const created = await chat(baseA, message("evict-c-0001", "third"));
    assert.equal(created.status, 200);

    const a = await sessionState(baseA, "evict-a-0001");
    const b = await sessionState(baseA, "evict-b-0001");
    const c = await sessionState(baseA, "evict-c-0001");
    assert.equal(a.live, true, "recently used session must survive");
    assert.equal(b.live, false, "LRU session should have been evicted");
    assert.equal(b.state, "closed");
    assert.equal(c.live, true);

    // The eviction is recorded in the transcript with a distinguishable reason.
    const transcript = await call<{ events: { type: string; data: Record<string, unknown> }[] }>(
      baseA,
      "/v1/sessions/evict-b-0001/transcript?limit=200&tail=true",
    );
    assert.ok(
      transcript.body.events.some(
        (event) => event.type === "session_closed" && event.data.reason === "evicted",
      ),
      "expected a session_closed event with reason=evicted",
    );

    await call(baseA, "/v1/sessions/evict-a-0001", { method: "DELETE" });
    await call(baseA, "/v1/sessions/evict-c-0001", { method: "DELETE" });
  });

  it("never evicts a session that is waiting for approval", async () => {
    await closeAllLive(baseA);
    assert.equal((await chat(baseA, message("evict-d-0001", "hold"))).status, 200);
    assert.equal((await chat(baseA, message("evict-e-0001", "idle"))).status, 200);

    // A turn that parks on a permission request: state = waiting_approval.
    const pending = chat(baseA, message("evict-d-0001", "ask me", { agentApproval: "ask" }));
    await waitForState(baseA, "evict-d-0001", "waiting_approval");

    const created = await chat(baseA, message("evict-f-0001", "newcomer"));
    assert.equal(created.status, 200);

    const d = await sessionState(baseA, "evict-d-0001");
    const e = await sessionState(baseA, "evict-e-0001");
    assert.equal(d.live, true, "a session waiting for approval must not be evicted");
    assert.equal(d.state, "waiting_approval");
    assert.equal(e.live, false, "the idle session is the eviction candidate");

    // Let the parked turn finish, then clean up.
    const approvals = await call<{ approvals: { id: string }[] }>(
      baseA,
      "/v1/sessions/evict-d-0001/approvals",
    );
    const approvalId = approvals.body.approvals[0]?.id;
    assert.ok(approvalId, "expected a pending approval");
    await call(baseA, `/v1/sessions/evict-d-0001/approvals/${approvalId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow_once" }),
    });
    assert.equal((await pending).status, 200);

    await call(baseA, "/v1/sessions/evict-d-0001", { method: "DELETE" });
    await call(baseA, "/v1/sessions/evict-f-0001", { method: "DELETE" });
  });

  it("rejects with 429 when eviction is disabled", async () => {
    await closeAllLive(baseB);
    assert.equal((await chat(baseB, message("evict-x-0001", "only one"))).status, 200);

    const second = await chat(baseB, message("evict-y-0001", "no room"));
    assert.equal(second.status, 429);
    assert.equal(second.body.error.code, "concurrency_limit");

    await call(baseB, "/v1/sessions/evict-x-0001", { method: "DELETE" });
  });
});