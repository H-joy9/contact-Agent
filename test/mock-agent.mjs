#!/usr/bin/env node
// A deterministic ACP agent for tests. Speaks newline-delimited JSON-RPC over stdio.
//
// Sessions are keyed by ACP session id, so one process can serve several
// concurrently — the same shape codex/qoder expose — which lets the gateway's
// multiplexing path be tested without a real vendor agent.
import readline from "node:readline";

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });

let nextRequestId = 1000;
let nextSessionSeq = 1;

/** Live sessions. `active` is the in-flight prompt, if any. */
const sessions = new Map(); // acpSessionId -> { model, active }
/** Sessions closed (or loaded by id) that `session/load` can restore. */
const archived = new Map(); // acpSessionId -> { model }

function newSessionId() {
  // PID keeps ids unique across process restarts within the same test run.
  return `mock-${process.pid}-${nextSessionSeq++}`;
}

function stateOf(sessionId) {
  return sessions.get(sessionId) ?? archived.get(sessionId);
}

function createState(sessionId, seed) {
  const state = { model: seed?.model ?? "mock-fast", active: undefined };
  sessions.set(sessionId, state);
  archived.delete(sessionId);
  return state;
}

/** Mirrors a real ACP agent: configOptions describe that session's state. */
function modelConfig(sessionId) {
  const state = stateOf(sessionId);
  const currentValue = state?.model ?? "mock-fast";
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: [
        { value: "mock-fast", name: "Mock Fast", description: "fastest" },
        { value: "mock-pro", name: "Mock Pro", description: "most capable" },
      ],
    },
  ];
}

const pendingPermissions = new Map(); // requestId -> resolve

function sendUpdate(sessionId, update) {
  out({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function sendChunk(sessionId, kind, text) {
  sendUpdate(sessionId, { sessionUpdate: kind, content: { type: "text", text } });
}

function requestPermission(sessionId, toolCall, options) {
  const id = String(nextRequestId++);
  const promise = new Promise((resolve) => pendingPermissions.set(id, resolve));
  out({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: { sessionId, toolCall, options },
  });
  return { id, promise };
}

async function handlePrompt(message) {
  const sessionId = message.params?.sessionId;
  const state = sessions.get(sessionId);
  if (!state) {
    fail(message.id, -32602, `unknown session: ${sessionId}`);
    return;
  }

  const prompt = Array.isArray(message.params?.prompt) ? message.params.prompt : [];
  const text = prompt.map((block) => block?.text ?? "").join("");
  state.active = { requestId: message.id, cancelled: false };

  // Two chunks, like a real streaming agent: exercises delta accumulation.
  sendChunk(sessionId, "agent_message_chunk", "收到: ");
  sendChunk(sessionId, "agent_message_chunk", text);
  sendChunk(sessionId, "agent_thought_chunk", "分析请求中…");
  sendUpdate(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    title: "Write demo.txt",
    kind: "edit",
    status: "pending",
    content: [],
  });

  const { id: permissionId, promise } = requestPermission(
    sessionId,
    {
      toolCallId: "tc-1",
      title: "Write demo.txt",
      kind: "edit",
      status: "pending",
    },
    [
      { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
      { optionId: "allow_always", name: "本会话允许", kind: "allow_always" },
      { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
    ],
  );

  state.active.permissionId = permissionId;

  const decision = await promise;
  pendingPermissions.delete(permissionId);
  state.active.permissionId = undefined;

  if (state.active?.cancelled) return;

  const selected =
    decision?.outcome?.outcome === "selected" ? String(decision.outcome.optionId) : "";

  if (!selected || selected.startsWith("reject")) {
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "rejected" } }],
    });
    sendChunk(sessionId, "agent_message_chunk", "已取消该操作。");
    respond(message.id, { stopReason: "end_turn" });
    state.active = undefined;
    return;
  }

  sendUpdate(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-1",
    status: "completed",
    content: [{ type: "diff", path: "demo.txt", oldText: "", newText: "hello\n" }],
  });
  sendChunk(sessionId, "agent_message_chunk", "完成。");
  sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 42, size: 1000 });
  respond(message.id, { stopReason: "end_turn" });
  state.active = undefined;
}

function handleCancel(message) {
  const sessionId = message.params?.sessionId;
  const state = sessions.get(sessionId);
  const active = state?.active;
  if (!active) return;

  active.cancelled = true;
  if (active.permissionId) {
    const resolve = pendingPermissions.get(active.permissionId);
    pendingPermissions.delete(active.permissionId);
    resolve?.({ outcome: { outcome: "cancelled" } });
  }
  sendChunk(sessionId, "agent_message_chunk", "已取消。");
  respond(active.requestId, { stopReason: "cancelled" });
  state.active = undefined;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  // Response from the client to a permission request.
  if (message.method === undefined) {
    const resolve = pendingPermissions.get(message.id);
    if (resolve) {
      pendingPermissions.delete(message.id);
      resolve(message.result ?? { outcome: { outcome: "cancelled" } });
    }
    return;
  }

  switch (message.method) {
    case "initialize":
      respond(message.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionList: false,
          sessionFork: false,
          sessionResume: true,
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
      });
      return;

    case "session/new": {
      // Deterministic failure hook for gateway tests: a shared process must
      // survive one bad session/new instead of taking every session down.
      if (String(message.params?.cwd ?? "").includes("mock-new-fail")) {
        fail(message.id, -32000, "synthetic session/new failure");
        return;
      }
      const sessionId = newSessionId();
      createState(sessionId);
      respond(message.id, {
        sessionId,
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: modelConfig(sessionId),
      });
      return;
    }

    case "session/set_config_option": {
      const { sessionId, configId, value } = message.params ?? {};
      const state = sessions.get(sessionId);
      if (!state) {
        fail(message.id, -32602, `unknown session: ${sessionId}`);
        return;
      }
      if (configId === "model") {
        state.model = String(value);
        respond(message.id, { configOptions: modelConfig(sessionId) });
      } else {
        fail(message.id, -32602, `unknown configId: ${configId}`);
      }
      return;
    }

    case "session/load": {
      const sessionId = message.params?.sessionId;
      if (sessions.has(sessionId)) {
        // Already live (e.g. close was skipped): report its state instead of
        // failing the way a real agent would with "already exists".
        respond(message.id, { configOptions: modelConfig(sessionId) });
        return;
      }
      createState(sessionId, archived.get(sessionId));
      // The gateway relies on config coming back to keep `model` working.
      respond(message.id, { configOptions: modelConfig(sessionId) });
      return;
    }

    case "session/prompt": {
      const sessionId = message.params?.sessionId;
      handlePrompt(message).catch((err) => {
        fail(message.id, -32000, String(err?.message ?? err));
      });
      return;
    }

    case "session/cancel":
      handleCancel(message);
      return;

    case "session/close": {
      const sessionId = message.params?.sessionId;
      const state = sessions.get(sessionId);
      if (state) {
        archived.set(sessionId, { model: state.model });
        sessions.delete(sessionId);
      }
      respond(message.id, {});
      return;
    }

    case "session/set_mode":
      respond(message.id, {});
      return;

    default:
      if (message.id !== undefined) fail(message.id, -32601, `method not found: ${message.method}`);
  }
});
