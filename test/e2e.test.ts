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

const root = mkdtempSync(path.join(tmpdir(), "agw-e2e-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-ws-"));
const dataDir = path.join(root, "data");

let server: FastifyInstance;
let ctx: AppContext;
let base: string;

const config: Config = {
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

before(async () => {
  ctx = createContext(config, createLogger("silent"));
  server = await buildServer(ctx);
  base = await server.listen({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  try {
    await ctx.manager.closeAll();
  } catch {
    /* ignore */
  }
  await server.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

async function json<T>(input: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${input}`, init);
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

async function closeSession(id: string): Promise<void> {
  await fetch(`${base}/v1/sessions/${id}`, { method: "DELETE" });
}

async function approve(sessionId: string, approvalId: string, decision: string): Promise<void> {
  const response = await fetch(`${base}/v1/sessions/${sessionId}/approvals/${approvalId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision }),
  });
  assert.equal(response.status, 204);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Chunk {
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
}

async function collectText(response: Response): Promise<{ text: string; done: boolean }> {
  let text = "";
  let done = false;
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done: ended, value } = await reader.read();
    if (ended) break;
    buffer += decoder.decode(value, { stream: true });

    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (data === "[DONE]") done = true;
      else if (data) {
        const chunk = JSON.parse(data) as Chunk;
        text += String(chunk.choices?.[0]?.delta?.content ?? "");
      }
      index = buffer.indexOf("\n\n");
    }
  }
  return { text, done };
}

interface TurnOptions {
  sessionId: string;
  input: string;
  agent?: string;
  workspace?: string;
  agentApproval?: "ask" | "allow_once" | "deny";
  decision?: string;
}

async function runTurn(opts: TurnOptions): Promise<{
  status: number;
  headers: Headers;
  text: string;
  done: boolean;
}> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: opts.sessionId,
      messages: [{ role: "user", content: opts.input }],
      stream: true,
      agentApproval: opts.agentApproval ?? "ask",
      ...(opts.agent ? { agentId: opts.agent } : {}),
      ...(opts.workspace ? { agentWorkspace: opts.workspace } : {}),
    }),
  });

  if (!response.ok) {
    return { status: response.status, headers: response.headers, text: "", done: false };
  }

  const collector = collectText(response);

  if ((opts.agentApproval ?? "ask") === "ask" && opts.decision) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const pending = await json<{ approvals: { id: string }[] }>(
        `/v1/sessions/${opts.sessionId}/approvals`,
      );
      const approval = pending.body.approvals?.[0];
      if (approval) {
        await approve(opts.sessionId, approval.id, opts.decision);
        break;
      }
      await sleep(50);
    }
  }

  const { text, done } = await collector;
  return { status: response.status, headers: response.headers, text, done };
}

async function chatOnce(opts: TurnOptions): Promise<{ content: string; headers: Headers }> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: opts.sessionId,
      messages: [{ role: "user", content: opts.input }],
      stream: false,
      agentApproval: opts.agentApproval ?? "allow_once",
      ...(opts.agent ? { agentId: opts.agent } : {}),
      ...(opts.workspace ? { agentWorkspace: opts.workspace } : {}),
    }),
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    choices: { message: { content: string } }[];
  };
  return { content: body.choices[0]!.message.content, headers: response.headers };
}

describe("agent gateway e2e", () => {
  it("discovers the mock agent", async () => {
    const { status, body } = await json<{
      agents: { id: string; state: string; integrated: boolean }[];
    }>("/v1/agents");
    assert.equal(status, 200);
    const mock = body.agents.find((agent) => agent.id === "mock");
    assert.equal(mock?.state, "ready");
    assert.equal(mock?.integrated, true);
  });

  it("rejects an invalid workspace on create", async () => {
    const { status, body } = await json<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "mock",
        sessionId: "test-invalid-ws-01",
        agentWorkspace: "relative/path",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, "invalid_workspace");
  });

  it("requires agentId for an unknown session", async () => {
    const { status, body } = await json<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "test-unknown-001",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, "invalid_request");
  });

  it("rejects malformed session ids", async () => {
    const { status, body } = await json<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "mock",
        sessionId: "bad id!",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, "invalid_session_id");
  });

  it("runs a full turn with approval and persists the transcript", async () => {
    const sessionId = "test-full-turn-01";
    try {
      const result = await runTurn({
        sessionId,
        agent: "mock",
        workspace,
        input: "hello",
        decision: "allow_once",
      });

      assert.equal(result.status, 200);
      assert.equal(result.done, true);
      assert.equal(result.headers.get("x-agent-session-path"), "created");
      assert.ok(result.text.includes("收到: hello"));
      assert.ok(result.text.includes("完成。"));

      const transcript = await json<{ events: { type: string; seq: number }[] }>(
        `/v1/sessions/${sessionId}/transcript?limit=200`,
      );
      assert.equal(transcript.status, 200);
      const types = transcript.body.events.map((event) => event.type);
      for (const expected of [
        "turn_started",
        "message_delta",
        "tool_call",
        "permission_request",
        "permission_resolved",
        "turn_finished",
      ]) {
        assert.ok(types.includes(expected), `missing ${expected} in transcript`);
      }

      const seqs = transcript.body.events.map((event) => event.seq);
      assert.deepEqual(
        seqs,
        [...seqs].sort((a, b) => a - b),
      );
    } finally {
      await closeSession(sessionId);
    }
  });

  it("attaches on the second send and rejects mismatched params", async () => {
    const sessionId = "test-attach-01";
    try {
      const first = await chatOnce({ sessionId, agent: "mock", workspace, input: "first" });
      assert.equal(first.headers.get("x-agent-session-path"), "created");

      const second = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: first.content },
            { role: "user", content: "second" },
          ],
          agentApproval: "allow_once",
        }),
      });
      assert.equal(second.status, 200);
      assert.equal(second.headers.get("x-agent-session-path"), "attached");
      await second.json();

      const mismatch = await json<{ error: { code: string } }>("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          agentId: "qoder",
          messages: [{ role: "user", content: "x" }],
        }),
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.body.error.code, "param_mismatch");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("runs two sessions concurrently", async () => {
    const a = "test-conc-a-01";
    const b = "test-conc-b-01";
    try {
      const [first, second] = await Promise.all([
        chatOnce({ sessionId: a, agent: "mock", workspace, input: "A" }),
        chatOnce({ sessionId: b, agent: "mock", workspace, input: "B" }),
      ]);
      assert.ok(first.content.includes("收到: A"));
      assert.ok(second.content.includes("收到: B"));
    } finally {
      await closeSession(a);
      await closeSession(b);
    }
  });

  it("resumes a dead session via session/load", async () => {
    const sessionId = "test-resume-01";
    const first = await chatOnce({ sessionId, agent: "mock", workspace, input: "seed" });
    await closeSession(sessionId);

    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        messages: [
          { role: "user", content: "seed" },
          { role: "assistant", content: first.content },
          { role: "user", content: "continue" },
        ],
        agentApproval: "allow_once",
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-agent-session-path"), "resumed");

    await response.json();
    await closeSession(sessionId);
  });

  it("handles a rejected approval", async () => {
    const sessionId = "test-reject-01";
    try {
      const result = await runTurn({
        sessionId,
        agent: "mock",
        workspace,
        input: "reject me",
        decision: "reject_once",
      });
      assert.ok(result.text.includes("已取消"), `unexpected text: ${result.text}`);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("returns 404 for an unknown session", async () => {
    const { status } = await json<{ error: { code: string } }>("/v1/sessions/s_missing");
    assert.equal(status, 404);
  });

  it("reports health and doctor", async () => {
    const health = await json<{ ok: boolean }>("/v1/health");
    assert.equal(health.body.ok, true);
    const doctor = await json<{ ok: boolean; agents: { ready: number } }>("/v1/doctor");
    assert.equal(doctor.body.ok, true);
    assert.ok(doctor.body.agents.ready >= 1);
  });
});
