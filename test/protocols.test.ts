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

const root = mkdtempSync(path.join(tmpdir(), "agw-proto-"));
const workspace = mkdtempSync(path.join(tmpdir(), "agw-proto-ws-"));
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
  maxConcurrentSessions: 10,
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

interface CallResult<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

async function call<T = unknown>(pathname: string, init?: RequestInit): Promise<CallResult<T>> {
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body: body as T, headers: response.headers };
}

async function chat(body: Record<string, unknown>): Promise<CallResult<Record<string, any>>> {
  return call<Record<string, any>>("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface Chunk {
  id: string;
  object: string;
  choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[];
  usage?: Record<string, number>;
}

async function collectSse(response: Response): Promise<{ chunks: Chunk[]; done: boolean }> {
  const chunks: Chunk[] = [];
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
      else if (data) chunks.push(JSON.parse(data) as Chunk);
      index = buffer.indexOf("\n\n");
    }
  }
  return { chunks, done };
}

function textOfChunks(chunks: Chunk[]): string {
  return chunks.map((chunk) => String(chunk.choices?.[0]?.delta?.content ?? "")).join("");
}

async function rpc(
  agentId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<CallResult<Record<string, any>>> {
  return call<Record<string, any>>(`/agents/${agentId}/a2a`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "req-1", method, params }),
  });
}

function userMessage(text: string, metadata?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: "message",
    messageId: `m-${Math.random().toString(36).slice(2, 10)}`,
    role: "user",
    parts: [{ kind: "text", text }],
    ...(metadata ? { metadata } : {}),
  };
}

async function closeSession(id: string): Promise<void> {
  await fetch(`${base}/v1/sessions/${id}`, { method: "DELETE" });
}

describe("OpenAI-compatible surface", () => {
  it("streams a turn as chat.completion.chunk frames and ends with [DONE]", async () => {
    const sessionId = "oai-stream-0001";
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: "mock",
          sessionId,
          agentWorkspace: workspace,
          messages: [{ role: "user", content: "hello" }],
          stream: true,
          agentApproval: "allow_once",
        }),
      });

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-agent-session-id"), sessionId);
      assert.equal(response.headers.get("x-agent-session-path"), "created");
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

      const { chunks, done } = await collectSse(response);
      assert.equal(done, true);
      assert.ok(chunks.length >= 3);

      const text = textOfChunks(chunks);
      assert.ok(text.includes("收到: hello"), `unexpected text: ${text}`);
      assert.ok(text.includes("完成。"), `unexpected text: ${text}`);

      const last = chunks[chunks.length - 1]!;
      assert.equal(last.choices[0]!.finish_reason, "stop");
      assert.equal(last.object, "chat.completion.chunk");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("returns a chat.completion object when stream=false", async () => {
    const sessionId = "oai-buffer-0001";
    try {
      const { status, body, headers } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "buffered" }],
        stream: false,
        agentApproval: "allow_once",
      });

      assert.equal(status, 200);
      assert.equal(headers.get("x-agent-session-id"), sessionId);
      assert.equal(body.object, "chat.completion");
      assert.equal(body.choices[0].finish_reason, "stop");
      assert.ok(String(body.choices[0].message.content).includes("收到: buffered"));
    } finally {
      await closeSession(sessionId);
    }
  });

  it("attaches when the caller replays the same history", async () => {
    const sessionId = "oai-attach-0001";
    try {
      const first = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "first" }],
        agentApproval: "allow_once",
      });
      assert.equal(first.status, 200);
      const answer = first.body.choices[0].message.content as string;

      const second = await chat({
        sessionId,
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: answer },
          { role: "user", content: "second" },
        ],
        agentApproval: "allow_once",
      });

      assert.equal(second.status, 200);
      assert.equal(second.headers.get("x-agent-session-path"), "attached");
      assert.equal(second.headers.get("x-agent-session-id"), sessionId);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("treats a single-message turn on an existing session as continue, not diverge", async () => {
    // A single user message carries no caller history, so there is nothing to
    // diverge: the turn appends to the live conversation instead of forking.
    const sessionId = "oai-diverge-0001";
    try {
      await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "alpha" }],
        agentApproval: "allow_once",
      });

      const followUp = await chat({
        sessionId,
        messages: [{ role: "user", content: "totally different" }],
        agentApproval: "allow_once",
      });

      assert.equal(followUp.status, 200);
      assert.equal(followUp.headers.get("x-agent-session-id"), sessionId);
      assert.equal(followUp.headers.get("x-agent-session-path"), "attached");
      assert.equal(followUp.headers.get("x-agent-context-mode"), "full");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("starts a fresh session when the caller's real history diverges", async () => {
    // With ≥2 messages the prefixHash guard applies: the caller supplied a
    // transcript that is not the one this session consumed → fork, never mix.
    const sessionId = "oai-diverge-0002";
    try {
      await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "alpha" }],
        agentApproval: "allow_once",
      });

      const diverged = await chat({
        sessionId,
        messages: [
          { role: "user", content: "old question" },
          { role: "assistant", content: "old answer" },
          { role: "user", content: "totally different" },
        ],
        agentApproval: "allow_once",
      });

      assert.equal(diverged.status, 200);
      const newId = diverged.headers.get("x-agent-session-id");
      assert.ok(newId && newId !== sessionId, "expected a new session id");
      assert.equal(diverged.headers.get("x-agent-session-path"), "created");
      assert.equal(diverged.headers.get("x-agent-context-mode"), "degraded");
      if (newId) await closeSession(newId);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("accepts standard no-op fields without failing", async () => {
    const sessionId = "oai-noop-0001";
    try {
      const { status } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "noop" }],
        agentApproval: "allow_once",
        temperature: 0.2,
        top_p: 0.9,
        seed: 42,
        stop: ["\n\n"],
        presence_penalty: 0,
        response_format: { type: "text" },
      });
      assert.equal(status, 200);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("warns instead of failing when tools are supplied", async () => {
    const sessionId = "oai-tools-0001";
    try {
      const { status, headers } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "tools" }],
        agentApproval: "allow_once",
        tools: [{ type: "function", function: { name: "x", parameters: {} } }],
      });
      assert.equal(status, 200);
      assert.match(headers.get("x-agent-warning") ?? "", /tools-not-supported/);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("rejects n > 1", async () => {
    const { status, body } = await chat({
      agentId: "mock",
      messages: [{ role: "user", content: "twice" }],
      n: 2,
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, "n_not_supported");
  });

  it("maps an unknown model to 404 model_not_found", async () => {
    const sessionId = "oai-model-bad-01";
    try {
      const { status, body } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        model: "gpt-4o",
        messages: [{ role: "user", content: "model" }],
        agentApproval: "allow_once",
      });
      assert.equal(status, 404);
      assert.equal(body.error.code, "model_not_found");
      assert.equal(body.error.param, "model");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("applies a known model through the session config", async () => {
    const sessionId = "oai-model-ok-001";
    try {
      const { status } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        model: "mock-pro",
        messages: [{ role: "user", content: "model" }],
        agentApproval: "allow_once",
      });
      assert.equal(status, 200);

      const cfg = await call<{ configOptions: { id: string; currentValue: string }[] }>(
        `/v1/sessions/${sessionId}/config`,
      );
      const model = cfg.body.configOptions.find((option) => option.id === "model");
      assert.equal(model?.currentValue, "mock-pro");

      // The archive must be able to answer "which model did this run use?".
      const meta = await call<{ model?: string }>(`/v1/sessions/${sessionId}`);
      assert.equal(meta.body.model, "mock-pro");

      const list = await call<{ sessions: { id: string; model?: string }[] }>("/v1/sessions");
      const archived = list.body.sessions.find((session) => session.id === sessionId);
      assert.equal(archived?.model, "mock-pro");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("keeps model selection working after resuming a closed session", async () => {
    // Regression: session/load returns configOptions exactly like session/new.
    // Dropping them made the gateway report model_switch_unsupported for any
    // resume, even on agents that had just accepted a model switch.
    const sessionId = "oai-model-resume-01";
    try {
      const first = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "first" }],
        agentApproval: "allow_once",
      });
      assert.equal(first.status, 200);
      await closeSession(sessionId);

      const resumed = await chat({
        sessionId,
        model: "mock-pro",
        messages: [{ role: "user", content: "after resume" }],
        agentApproval: "allow_once",
      });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.headers.get("x-agent-session-path"), "resumed");

      const cfg = await call<{ configOptions: { id: string; currentValue: string }[] }>(
        `/v1/sessions/${sessionId}/config`,
      );
      const model = cfg.body.configOptions.find((option) => option.id === "model");
      assert.equal(model?.currentValue, "mock-pro");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("keeps the default model when the caller omits it", async () => {
    const sessionId = "oai-model-default-1";
    try {
      const { status } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "default model" }],
        agentApproval: "allow_once",
      });
      assert.equal(status, 200);

      const cfg = await call<{ configOptions: { id: string; currentValue: string }[] }>(
        `/v1/sessions/${sessionId}/config`,
      );
      const model = cfg.body.configOptions.find((option) => option.id === "model");
      assert.equal(model?.currentValue, "mock-fast");
    } finally {
      await closeSession(sessionId);
    }
  });

  it("lists observed models at GET /v1/models", async () => {
    const { status, body } = await call<{ object: string; data: { id: string; owned_by: string }[] }>(
      "/v1/models",
    );
    assert.equal(status, 200);
    assert.equal(body.object, "list");
    const ids = body.data.map((model) => model.id);
    assert.ok(ids.includes("mock-fast"), `models: ${ids.join(",")}`);
    assert.ok(ids.includes("mock-pro"));
    assert.ok(body.data.every((model) => typeof model.owned_by === "string"));
  });

  it("auto-denies approvals when agentApproval=deny", async () => {
    const sessionId = "oai-deny-0001";
    try {
      const { status, body } = await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "deny" }],
        agentApproval: "deny",
      });
      assert.equal(status, 200);
      const content = String(body.choices[0].message.content);
      assert.ok(content.includes("已取消"), `unexpected content: ${content}`);
    } finally {
      await closeSession(sessionId);
    }
  });
});

describe("A2A surface", () => {
  it("serves a per-agent card", async () => {
    const { status, body } = await call<Record<string, any>>(
      "/agents/mock/.well-known/agent-card.json",
    );
    assert.equal(status, 200);
    assert.equal(body.protocolVersion, "1.0");
    assert.equal(body.capabilities.streaming, true);
    assert.equal(body.capabilities.pushNotifications, false);
    assert.ok(String(body.url).endsWith("/agents/mock/a2a"));
    assert.ok(Array.isArray(body.skills) && body.skills.length > 0);
  });

  it("serves an aggregate card", async () => {
    const { status, body } = await call<Record<string, any>>("/.well-known/agent-card.json");
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.skills));
    assert.ok(body.skills.some((skill: { id: string }) => skill.id === "mock"));
  });

  it("runs a task through message/send, parks on input-required and resumes", async () => {
    const created = await rpc("mock", "message/send", {
      message: userMessage("hello a2a", { workspace }),
    });

    assert.equal(created.status, 200);
    const task = created.body.result as Record<string, any>;
    assert.equal(task.kind, "task");
    assert.equal(task.status.state, "TASK_STATE_INPUT_REQUIRED");

    const dataPart = (task.status.message.parts as { kind: string; data?: Record<string, any> }[]).find(
      (part) => part.kind === "data",
    );
    assert.ok(dataPart?.data, "expected an approval_request data part");
    assert.equal(dataPart!.data!.type, "approval_request");
    const approvalId = String(dataPart!.data!.approvalId);

    const resumed = await rpc("mock", "message/send", {
      message: {
        kind: "message",
        messageId: "approve-1",
        role: "user",
        contextId: task.contextId,
        taskId: task.id,
        parts: [
          {
            kind: "data",
            data: { type: "approval_response", approvalId, optionId: "allow_once" },
          },
        ],
      },
    });
    assert.equal(resumed.status, 200);

    let current = resumed.body.result as Record<string, any>;
    for (let attempt = 0; attempt < 50 && current.status.state !== "TASK_STATE_COMPLETED"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const fetched = await rpc("mock", "tasks/get", { id: task.id });
      current = fetched.body.result as Record<string, any>;
    }

    assert.equal(current.status.state, "TASK_STATE_COMPLETED");
    const artifact = (current.artifacts ?? [])[0] as Record<string, any> | undefined;
    assert.ok(artifact, "expected an artifact");
    assert.ok(String(artifact!.parts[0].text).includes("完成。"));

    await closeSession(String(task.contextId));
  });

  it("streams status and artifact events", async () => {
    const response = await fetch(`${base}/agents/mock/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "stream-1",
        method: "message/stream",
        params: { message: userMessage("stream me", { workspace }) },
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Record<string, any>[] = [];
    let contextId = "";
    let finished = false;

    const pump = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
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
          if (data) {
            const parsed = JSON.parse(data) as { result?: Record<string, any> };
            if (parsed.result) {
              events.push(parsed.result);
              if (parsed.result.contextId) contextId = String(parsed.result.contextId);
              if (parsed.result.kind === "status-update" && parsed.result.final) {
                finished = true;
                return;
              }
            }
          }
          index = buffer.indexOf("\n\n");
        }
      }
    };

    // Resolve the approval as soon as it is announced.
    const watcher = (async () => {
      while (!finished) {
        if (contextId) {
          const pending = await call<{ approvals: { id: string }[] }>(
            `/v1/sessions/${contextId}/approvals`,
          );
          const approval = pending.body.approvals?.[0];
          if (approval) {
            await call(`/v1/sessions/${contextId}/approvals/${approval.id}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ decision: "allow_once" }),
            });
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("A2A stream timed out")), 30_000),
    );
    await Promise.race([pump(), timeout]);
    await watcher;

    assert.equal(finished, true, "stream did not reach a final status update");
    assert.ok(events.some((event) => event.kind === "artifact-update"));
    assert.ok(
      events.some(
        (event) => event.kind === "status-update" && event.status.state === "TASK_STATE_COMPLETED",
      ),
    );

    if (contextId) await closeSession(contextId);
  });

  it("cancels a task", async () => {
    const created = await rpc("mock", "message/send", {
      message: userMessage("cancel me", { workspace }),
    });
    const task = created.body.result as Record<string, any>;
    assert.equal(task.status.state, "TASK_STATE_INPUT_REQUIRED");

    const canceled = await rpc("mock", "tasks/cancel", { id: task.id });
    assert.equal(canceled.status, 200);
    const after = canceled.body.result as Record<string, any>;
    assert.equal(after.status.state, "TASK_STATE_CANCELED");

    await closeSession(String(task.contextId));
  });

  it("declares the approval extension on the agent card", async () => {
    const { body } = await call<Record<string, any>>("/agents/mock/.well-known/agent-card.json");
    const extensions = body.capabilities.extensions as { uri: string; required: boolean }[];
    assert.ok(Array.isArray(extensions) && extensions.length > 0);
    const approval = extensions.find((item) => item.uri.includes("approval"));
    assert.ok(approval, "expected an approval extension");
    assert.equal(approval!.required, false);
  });

  it("echoes a negotiated extension and rejects an unknown one", async () => {
    const accepted = await call<Record<string, any>>("/agents/mock/a2a", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "a2a-extensions": "urn:agent-gateway:ext:approval:v1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "ext-1", method: "tasks/list", params: {} }),
    });
    assert.equal(accepted.status, 200);
    assert.match(accepted.headers.get("a2a-extensions") ?? "", /urn:agent-gateway:ext:approval:v1/);
    assert.ok(accepted.body.result);

    const rejected = await call<Record<string, any>>("/agents/mock/a2a", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "a2a-extensions": "urn:nope:unknown:v9",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "ext-2", method: "tasks/list", params: {} }),
    });
    assert.equal(rejected.body.error.code, -32004);
  });

  it("lists tasks and filters by contextId", async () => {
    const created = await rpc("mock", "message/send", {
      message: userMessage("list me", { workspace }),
    });
    const task = created.body.result as Record<string, any>;

    const all = await rpc("mock", "tasks/list", { pageSize: 10 });
    assert.equal(all.status, 200);
    const tasks = all.body.result.tasks as { id: string; contextId: string }[];
    assert.ok(tasks.some((item) => item.id === task.id));

    const filtered = await rpc("mock", "tasks/list", {
      contextId: task.contextId,
      pageSize: 10,
    });
    const scoped = filtered.body.result.tasks as { id: string; contextId: string }[];
    assert.ok(scoped.length >= 1);
    assert.ok(scoped.every((item) => item.contextId === task.contextId));

    await closeSession(String(task.contextId));
  });

  it("applies message.metadata.model through the session config", async () => {
    const contextId = "a2a-model-0001";
    try {
      const { status, body } = await rpc("mock", "message/send", {
        message: {
          ...userMessage("pick a model", { workspace, model: "mock-pro" }),
          contextId,
        },
      });
      assert.equal(status, 200);
      assert.ok(body.result, `unexpected response: ${JSON.stringify(body)}`);

      const cfg = await call<{ configOptions: { id: string; currentValue: string }[] }>(
        `/v1/sessions/${contextId}/config`,
      );
      const model = cfg.body.configOptions.find((option) => option.id === "model");
      assert.equal(model?.currentValue, "mock-pro");
    } finally {
      await closeSession(contextId);
    }
  });

  it("rejects an unknown message.metadata.model", async () => {
    const contextId = "a2a-model-bad-01";
    try {
      const { status, body } = await rpc("mock", "message/send", {
        message: {
          ...userMessage("pick a bad model", { workspace, model: "gpt-4o" }),
          contextId,
        },
      });
      assert.equal(status, 200);
      assert.equal(body.error.code, -32602);
      assert.match(String(body.error.message), /gpt-4o.*not found/);
    } finally {
      await closeSession(contextId);
    }
  });

  it("returns a JSON-RPC error for an unknown task", async () => {
    const { status, body } = await rpc("mock", "tasks/get", { id: "task-missing" });
    assert.equal(status, 200);
    assert.equal(body.error.code, -32001);
  });

  it("returns a JSON-RPC error for an unknown method", async () => {
    const { body } = await rpc("mock", "nope/nope", {});
    assert.equal(body.error.code, -32601);
  });

  it("rejects an unknown agent", async () => {
    const { body } = await rpc("does-not-exist", "message/send", {
      message: userMessage("hi", { workspace }),
    });
    assert.equal(body.error.code, -32602);
  });
});

describe("Model discovery", () => {
  interface RefreshResult {
    agentId: string;
    models: string[];
    source: "live" | "probe";
  }

  const refresh = (agentId: string): Promise<CallResult<RefreshResult>> =>
    call<RefreshResult>(`/v1/agents/${agentId}/models/refresh`, { method: "POST" });

  it("refreshes an agent's model list through a throwaway ACP session", async () => {
    // Make "nothing live" deterministic: any leftover session would make the
    // endpoint take the (cheaper) live path instead of probing.
    for (const id of ctx.manager.liveIds()) await closeSession(id);

    const { status, body } = await refresh("mock");
    assert.equal(status, 200);
    assert.equal(body.agentId, "mock");
    assert.deepEqual([...body.models].sort(), ["mock-fast", "mock-pro"]);
    // Nothing was live when this ran, so a real session/new produced the list.
    assert.equal(body.source, "probe");

    const listed = await call<{ data: { id: string; owned_by: string }[] }>("/v1/models");
    assert.ok(listed.body.data.some((model) => model.id === "mock-pro" && model.owned_by === "mock"));
  });

  it("reuses a live session instead of spawning another agent", async () => {
    const sessionId = "model-live-0001";
    try {
      await chat({
        agentId: "mock",
        sessionId,
        agentWorkspace: workspace,
        messages: [{ role: "user", content: "hold a session open" }],
        agentApproval: "allow_once",
      });

      const { status, body } = await refresh("mock");
      assert.equal(status, 200);
      assert.equal(body.source, "live");
      assert.ok(body.models.includes("mock-pro"), `models: ${body.models.join(",")}`);
    } finally {
      await closeSession(sessionId);
    }
  });

  it("rejects an unknown agent", async () => {
    const { status, body } = await refresh("does-not-exist");
    assert.equal(status, 404);
    assert.equal((body as Record<string, any>).error.code, "AGENT_NOT_FOUND");
  });
});

describe("Session control plane", () => {
  it("stops a running agent process but keeps the archive record", async () => {
    const sessionId = "ctl-close-0001";
    const created = await chat({
      agentId: "mock",
      sessionId,
      agentWorkspace: workspace,
      messages: [{ role: "user", content: "keep the session open" }],
      agentApproval: "allow_once",
    });
    assert.equal(created.status, 200);

    const closed = await call(`/v1/sessions/${sessionId}/close`, { method: "POST" });
    assert.equal(closed.status, 204);

    const after = await call<{ state: string; live: boolean }>(`/v1/sessions/${sessionId}`);
    assert.equal(after.body.state, "closed");
    assert.equal(after.body.live, false);

    // Closing an already-stopped session is a conflict, not a silent no-op.
    const again = await call<Record<string, any>>(`/v1/sessions/${sessionId}/close`, {
      method: "POST",
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "INVALID_STATE");

    // The record survives until explicitly deleted.
    const removed = await call(`/v1/sessions/${sessionId}`, { method: "DELETE" });
    assert.equal(removed.status, 204);
    const missing = await call(`/v1/sessions/${sessionId}`);
    assert.equal(missing.status, 404);
  });
});
