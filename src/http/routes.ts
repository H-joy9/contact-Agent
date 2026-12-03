export const ROUTES = {
  health: "/v1/health",
  doctor: "/v1/doctor",
  agents: "/v1/agents",
  agent: "/v1/agents/:id",
  agentModelsRefresh: "/v1/agents/:id/models/refresh",
  agentPath: "/v1/agents/:id/path",

  /** OpenAI-compatible conversation surface. */
  chatCompletions: "/v1/chat/completions",
  models: "/v1/models",

  /** A2A conversation surface. */
  agentCard: "/agents/:id/.well-known/agent-card.json",
  a2a: "/agents/:id/a2a",

  settings: "/v1/settings",
  sessions: "/v1/sessions",
  session: "/v1/sessions/:id",
  events: "/v1/sessions/:id/events",
  transcript: "/v1/sessions/:id/transcript",
  approvals: "/v1/sessions/:id/approvals",
  approval: "/v1/sessions/:id/approvals/:aid",
  config: "/v1/sessions/:id/config",
  interrupt: "/v1/sessions/:id/interrupt",
  closeSession: "/v1/sessions/:id/close",
} as const;

export interface Invocation {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  response?: string;
}

export function invocationFor(agentId: string): Record<string, Invocation> {
  return {
    chatCompletion: {
      method: "POST",
      path: ROUTES.chatCompletions,
      body: {
        model: "<model-id, optional>",
        agentId,
        sessionId: "<caller-generated-id>",
        agentWorkspace: "<absolute-path>",
        messages: [{ role: "user", content: "<text>" }],
        stream: true,
      },
      response: "text/event-stream (or JSON when stream=false)",
    },
    a2aSend: {
      method: "POST",
      path: `/agents/${agentId}/a2a`,
      body: {
        jsonrpc: "2.0",
        id: "1",
        method: "message/send",
        params: {
          message: {
            kind: "message",
            messageId: "<uuid>",
            role: "user",
            parts: [{ kind: "text", text: "<text>" }],
            metadata: { workspace: "<absolute-path>", model: "<model-id, optional>" },
          },
        },
      },
    },
    agentCard: { method: "GET", path: `/agents/${agentId}/.well-known/agent-card.json` },
    listModels: { method: "GET", path: ROUTES.models },
    listApprovals: { method: "GET", path: ROUTES.approvals },
    resolveApproval: {
      method: "POST",
      path: ROUTES.approval,
      body: { decision: "<optionId>" },
    },
    interrupt: { method: "POST", path: ROUTES.interrupt },
    listConfig: { method: "GET", path: ROUTES.config },
    setConfig: {
      method: "POST",
      path: ROUTES.config,
      body: { configId: "model", value: "<option-value>" },
    },
    getTranscript: { method: "GET", path: ROUTES.transcript },
    deleteSession: { method: "DELETE", path: ROUTES.session },
  };
}

export function snippetsFor(agentId: string, base = "http://127.0.0.1:8787"): Record<string, string> {
  const chatBody = `{"agentId":"${agentId}","sessionId":"my-session-01","agentWorkspace":"<absolute-path>","messages":[{"role":"user","content":"<text>"}],"stream":true}`;
  const a2aBody = `{"jsonrpc":"2.0","id":"1","method":"message/send","params":{"message":{"kind":"message","messageId":"m-1","role":"user","parts":[{"kind":"text","text":"<text>"}],"metadata":{"workspace":"<absolute-path>"}}}}`;
  // Single-quoted POSIX body; inner single quotes are the only escape concern.
  const sh = (body: string): string => body.replaceAll("'", "'\\''");

  return {
    openai: [
      `curl -N -X POST ${base}${ROUTES.chatCompletions} -H 'content-type: application/json' -d '${sh(chatBody)}'`,
      `# bash/zsh/Git Bash。非流式：把 stream 改为 false，返回标准 chat.completion 对象。`,
      `# sessionId 由调用方生成；再次发送相同 sessionId 即续接同一会话。`,
    ].join("\n"),
    a2a: [
      `curl -s -X POST ${base}/agents/${agentId}/a2a -H 'content-type: application/json' -d '${sh(a2aBody)}'`,
      `# bash/zsh/Git Bash。流式：把 method 改为 message/stream（返回 SSE 事件）。`,
      `# 审批：任务进入 TASK_STATE_INPUT_REQUIRED 后，用同一 taskId 回发 approval_response。`,
    ].join("\n"),
  };
}
