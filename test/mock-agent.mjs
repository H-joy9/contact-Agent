#!/usr/bin/env node
// A deterministic ACP agent for tests. Speaks newline-delimited JSON-RPC over stdio.
import readline from "node:readline";

const SESSION_ID = "mock-session-1";
const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });

let nextRequestId = 1000;
let sessionId = SESSION_ID;
const pendingPermissions = new Map(); // requestId -> resolve
const activePrompts = new Map(); // sessionId -> { requestId, permissionId, cancelled }

function sendUpdate(update) {
  out({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function sendChunk(kind, text) {
  sendUpdate({ sessionUpdate: kind, content: { type: "text", text } });
}

function requestPermission(toolCall, options) {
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
  const prompt = Array.isArray(message.params?.prompt) ? message.params.prompt : [];
  const text = prompt.map((block) => block?.text ?? "").join("");
  const active = activePrompts.get(sessionId);
  if (active) active.requestId = message.id;

  // Two chunks, like a real streaming agent: exercises delta accumulation.
  sendChunk("agent_message_chunk", "收到: ");
  sendChunk("agent_message_chunk", text);
  sendChunk("agent_thought_chunk", "分析请求中…");
  sendUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    title: "Write demo.txt",
    kind: "edit",
    status: "pending",
    content: [],
  });

  const { id: permissionId, promise } = requestPermission(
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

  if (active) active.permissionId = permissionId;

  const decision = await promise;
  pendingPermissions.delete(permissionId);
  if (active) active.permissionId = undefined;

  if (active?.cancelled) return;

  const selected =
    decision?.outcome?.outcome === "selected" ? String(decision.outcome.optionId) : "";

  if (!selected || selected.startsWith("reject")) {
    sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "rejected" } }],
    });
    sendChunk("agent_message_chunk", "已取消该操作。");
    respond(message.id, { stopReason: "end_turn" });
    activePrompts.delete(sessionId);
    return;
  }

  sendUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-1",
    status: "completed",
    content: [{ type: "diff", path: "demo.txt", oldText: "", newText: "hello\n" }],
  });
  sendChunk("agent_message_chunk", "完成。");
  sendUpdate({ sessionUpdate: "usage_update", used: 42, size: 1000 });
  respond(message.id, { stopReason: "end_turn" });
  activePrompts.delete(sessionId);
}

function handleCancel(message) {
  const target = message.params?.sessionId ?? sessionId;
  const active = activePrompts.get(target);
  if (!active) return;

  active.cancelled = true;
  if (active.permissionId) {
    const resolve = pendingPermissions.get(active.permissionId);
    pendingPermissions.delete(active.permissionId);
    resolve?.({ outcome: { outcome: "cancelled" } });
  }
  sendChunk("agent_message_chunk", "已取消。");
  respond(active.requestId, { stopReason: "cancelled" });
  activePrompts.delete(target);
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
        },
        authMethods: [],
      });
      return;

    case "session/new":
      sessionId = SESSION_ID;
      respond(message.id, {
        sessionId,
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "mock-fast",
            options: [
              { value: "mock-fast", name: "Mock Fast", description: "fastest" },
              { value: "mock-pro", name: "Mock Pro", description: "most capable" },
            ],
          },
        ],
      });
      return;

    case "session/set_config_option": {
      const { configId, value } = message.params ?? {};
      if (configId === "model") {
        respond(message.id, {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: value,
              options: [
                { value: "mock-fast", name: "Mock Fast", description: "fastest" },
                { value: "mock-pro", name: "Mock Pro", description: "most capable" },
              ],
            },
          ],
        });
      } else {
        fail(message.id, -32602, `unknown configId: ${configId}`);
      }
      return;
    }

    case "session/load":
      sessionId = message.params?.sessionId ?? SESSION_ID;
      respond(message.id, {});
      return;

    case "session/prompt": {
      const target = message.params?.sessionId ?? sessionId;
      activePrompts.set(target, { requestId: message.id, cancelled: false });
      handlePrompt(message).catch((err) => {
        fail(message.id, -32000, String(err?.message ?? err));
        activePrompts.delete(target);
      });
      return;
    }

    case "session/cancel":
      handleCancel(message);
      return;

    case "session/close":
      respond(message.id, {});
      return;

    case "session/set_mode":
      respond(message.id, {});
      return;

    default:
      if (message.id !== undefined) fail(message.id, -32601, `method not found: ${message.method}`);
  }
});
