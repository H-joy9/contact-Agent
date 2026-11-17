import {
  ArrowsInCardinal,
  Check,
  ClockCounterClockwise,
  Code,
  Copy,
  Cube,
  FloppyDisk,
  Info,
  Keyhole,
  Lock,
  PaperPlaneTilt,
  Play,
  Robot,
  ShieldCheck,
  TerminalWindow,
  Trash,
  Warning,
  Wrench,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { api, getAgents, getSessions, interruptSession, resolveApproval } from "../api/client";
import { streamMessage } from "../api/sse";
import type { AgentInfo, ApprovalOption, GatewayEvent } from "../types";
import { AgentStatusBadge } from "../components/AgentStatusBadge";

type Step = {
  id: string;
  label: string;
  method: "POST" | "GET" | "DELETE";
  path: string;
  body: string;
  note: string;
  response: string;
};

interface A2APart {
  kind: string;
  text?: string;
  data?: Record<string, unknown>;
}

interface A2ATaskLite {
  id: string;
  contextId: string;
  status: { state: string; message?: { parts?: A2APart[] } };
  artifacts?: { parts: A2APart[] }[];
}

interface A2AResponse {
  result?: A2ATaskLite;
  error?: { code: number; message: string };
}

const METHOD_COLOR: Record<string, string> = {
  GET: "get",
  POST: "post",
  DELETE: "del",
};

export function ApiConsolePage() {
  const [protocol, setProtocol] = useState<"openai" | "a2a">("openai");
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentId, setAgentId] = useState("");
  const [workspace, setWorkspace] = useState("E:\\dev\\my-project");
  const [input, setInput] = useState("总结这个仓库的 README");
  const [decision, setDecision] = useState("allow_once");

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const [activeAgents, setActiveAgents] = useState(0);
  const [runningSessions, setRunningSessions] = useState(0);

  useEffect(() => {
    void (async () => {
      try {
        const [list, sessions] = await Promise.all([getAgents(), getSessions()]);
        setAgents(list);
        const ready = list.filter((a) => a.state === "ready");
        setActiveAgents(ready.length);
        setAgentId(ready[0]?.id ?? "");
        setRunningSessions(
          sessions.filter((s) => ["ready", "busy", "waiting_approval"].includes(s.state)).length,
        );
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, []);

  const steps = useMemo<Step[]>(() => {
    const agent = agentId || "<agent>";

    const messageStep: Step = {
      id: "message",
      label: "发送消息",
      method: "POST",
      path: "/v1/chat/completions",
      body: JSON.stringify(
        {
          agentId: agent,
          sessionId: "<caller-generated-id>",
          agentWorkspace: workspace,
          messages: [{ role: "user", content: input || "<text>" }],
          stream: true,
        },
        null,
        2,
      ),
      note: "标准 OpenAI 接口：model 保持原义（选模型），扩展字段 agentId 选 Agent、sessionId 续接会话、agentWorkspace 指定工作区。stream=false 时返回标准 chat.completion 对象。",
      response: `200  text/event-stream
X-Agent-Session-Id: …
X-Agent-Session-Path: created
X-Agent-Context-Mode: full

data: {"id":"chatcmpl-…","object":"chat.completion.chunk",
       "choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"…","choices":[{"index":0,"delta":{"content":"我先看一下…"}}]}

data: {"…","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}
data: [DONE]`,
    };

    const a2aSend: Step = {
      id: "a2a",
      label: "发送任务",
      method: "POST",
      path: `/agents/${agent}/a2a`,
      body: JSON.stringify(
        {
          jsonrpc: "2.0",
          id: "1",
          method: "message/send",
          params: {
            message: {
              kind: "message",
              messageId: "m-1",
              role: "user",
              parts: [{ kind: "text", text: input || "<text>" }],
              metadata: { workspace },
            },
          },
        },
        null,
        2,
      ),
      note: "A2A 端点。需要审批时任务停在 TASK_STATE_INPUT_REQUIRED，用同一 taskId 回发 approval_response 续跑；流式用 message/stream。",
      response: `200
{ "jsonrpc": "2.0", "id": "1",
  "result": {
    "kind": "task",
    "id": "task-…",
    "contextId": "ctx-…",
    "status": { "state": "TASK_STATE_INPUT_REQUIRED", "message": { … } }
  } }`,
    };

    const a2aGet: Step = {
      id: "task-get",
      label: "查询任务",
      method: "POST",
      path: `/agents/${agent}/a2a`,
      body: JSON.stringify(
        { jsonrpc: "2.0", id: "2", method: "tasks/get", params: { id: "<taskId>" } },
        null,
        2,
      ),
      note: "任务状态机：SUBMITTED → WORKING → INPUT_REQUIRED → COMPLETED / FAILED / CANCELED。",
      response: `200
{ "jsonrpc": "2.0", "id": "2",
  "result": { "kind": "task", "id": "task-…",
              "status": { "state": "TASK_STATE_COMPLETED" },
              "artifacts": [ { "artifactId": "…", "parts": [ … ] } ] } }`,
    };

    const a2aList: Step = {
      id: "task-list",
      label: "列出任务",
      method: "POST",
      path: `/agents/${agent}/a2a`,
      body: JSON.stringify(
        {
          jsonrpc: "2.0",
          id: "3",
          method: "tasks/list",
          params: { contextId: "<contextId>", pageSize: 20 },
        },
        null,
        2,
      ),
      note: "标准任务列表。省略 contextId 即列出全部任务；pageToken 分页。",
      response: `200
{ "jsonrpc": "2.0", "id": "3",
  "result": { "tasks": [ … ], "nextPageToken": "20" } }`,
    };

    const a2aCancel: Step = {
      id: "task-cancel",
      label: "取消任务",
      method: "POST",
      path: `/agents/${agent}/a2a`,
      body: JSON.stringify(
        { jsonrpc: "2.0", id: "4", method: "tasks/cancel", params: { id: "<taskId>" } },
        null,
        2,
      ),
      note: "等价于控制面的 interrupt；任务最终进入 TASK_STATE_CANCELED。",
      response: `200
{ "jsonrpc": "2.0", "id": "4",
  "result": { "status": { "state": "TASK_STATE_CANCELED" } } }`,
    };

    const approvalStep: Step =
      protocol === "openai"
        ? {
            id: "approval",
            label: "解除审批",
            method: "POST",
            path: "/v1/sessions/{sessionId}/approvals/{approvalId}",
            body: JSON.stringify({ decision }, null, 2),
            note: "OpenAI 兼容没有中途打断语义，审批走带外端点；也可以用 agentApproval 请求级策略（allow_once / deny）自动处理。decision 必须是 options[].optionId 的原值。",
            response: `204 No Content`,
          }
        : {
            id: "approval",
            label: "解除审批（续跑）",
            method: "POST",
            path: `/agents/${agent}/a2a`,
            body: JSON.stringify(
              {
                jsonrpc: "2.0",
                id: "5",
                method: "message/send",
                params: {
                  message: {
                    kind: "message",
                    messageId: "m-2",
                    role: "user",
                    contextId: "<contextId>",
                    taskId: "<taskId>",
                    parts: [
                      {
                        kind: "data",
                        data: {
                          type: "approval_response",
                          approvalId: "<approvalId>",
                          optionId: decision,
                        },
                      },
                    ],
                  },
                },
              },
              null,
              2,
            ),
            note: "A2A 原生：INPUT_REQUIRED 的 status.message 里带 approval_request DataPart；以同一 taskId 回发 approval_response 即续跑。该约定由 Agent Card 的 capabilities.extensions 声明。",
            response: `200
{ "jsonrpc": "2.0", "id": "5",
  "result": { "status": { "state": "TASK_STATE_WORKING" } } }`,
          };

    const interruptStep: Step = {
      id: "interrupt",
      label: "中断",
      method: "POST",
      path: "/v1/sessions/{sessionId}/interrupt",
      body: "",
      note: "取消当前 turn，stopReason = cancelled。",
      response: `202 Accepted`,
    };

    const configStep: Step = {
      id: "config",
      label: "切换配置（可选）",
      method: "POST",
      path: "/v1/sessions/{sessionId}/config",
      body: JSON.stringify({ configId: "model", value: "<option-value>" }, null, 2),
      note: "网关私有控制面：两种标准协议都没有运行时配置的概念。Agent 未暴露 configOptions 时返回空数组。",
      response: `200
{ "configOptions": [ { "id": "model", "currentValue": "…", … } ] }`,
    };

    const transcriptStep: Step = {
      id: "transcript",
      label: "查历史（可选）",
      method: "GET",
      path: "/v1/sessions/{sessionId}/transcript?afterSeq=0",
      body: "",
      note: "网关私有控制面：完整事件（思考 / 工具 / diff），A2A 的 Task.history 只有消息。",
      response: `200
{ "events": [ … ], "nextSeq": 42 }`,
    };

    const deleteStep: Step = {
      id: "delete",
      label: "关闭会话（可选）",
      method: "DELETE",
      path: "/v1/sessions/{sessionId}",
      body: "",
      note: "结束会话并杀掉 Agent 进程树。",
      response: `204 No Content`,
    };

    return protocol === "openai"
      ? [messageStep, approvalStep, interruptStep, configStep, transcriptStep, deleteStep]
      : [a2aSend, a2aGet, a2aList, a2aCancel, approvalStep, configStep, transcriptStep, deleteStep];
  }, [protocol, agentId, workspace, input, decision]);

  const [activeStep, setActiveStep] = useState("message");
  const step = steps.find((s) => s.id === activeStep) ?? steps[0]!;

  // Keep the active step valid when the protocol switches.
  useEffect(() => {
    setActiveStep(protocol === "openai" ? "message" : "a2a");
  }, [protocol]);

  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };

  const urlOf = (s: Step): string => `${window.location.origin}${s.path}`;

  /**
   * Quoting differs per shell and no single curl form works everywhere:
   *  - POSIX shells (bash/zsh/Git Bash): single-quoted body, verbatim JSON
   *  - PowerShell (5 & 7): single-quoted body, inner single quotes doubled
   * Both are one-liners; backslash continuations break when pasted.
   */
  const curlShOf = (s: Step): string => {
    const host = window.location.origin;
    if (!s.body) {
      return `curl -X ${s.method} ${host}${s.path}`;
    }
    const bodyOneLine = s.body.replace(/\s*\n\s*/g, " ").replace(/'/g, "'\\''");
    return `curl -X ${s.method} ${host}${s.path} -H 'content-type: application/json' -d '${bodyOneLine}'`;
  };

  const curlPsOf = (s: Step): string => {
    const host = window.location.origin;
    if (!s.body) {
      return `curl.exe -X ${s.method} ${host}${s.path}`;
    }
    const bodyOneLine = s.body.replace(/\s*\n\s*/g, " ").replace(/'/g, "''");
    return `curl.exe -X ${s.method} ${host}${s.path} -H 'content-type: application/json' -d '${bodyOneLine}'`;
  };

  const runFlow = async () => {
    setRunning(true);
    setError(null);
    setLog([]);
    setSessionId(null);
    setApprovalId(null);
    const push = (line: string) => setLog((prev) => [...prev, line]);

    const callerSessionId = `api-console-${Date.now().toString(36)}`;
    try {
      if (protocol === "a2a") {
        const a2aCall = (payload: Record<string, unknown>): Promise<A2AResponse> =>
          api<A2AResponse>(`/agents/${agentId}/a2a`, {
            method: "POST",
            headers: { "a2a-extensions": "urn:agent-gateway:ext:approval:v1" },
            body: JSON.stringify(payload),
          });

        push(`POST /agents/${agentId}/a2a  message/send  contextId=${callerSessionId}`);
        setSessionId(callerSessionId);

        const sent = await a2aCall({
          jsonrpc: "2.0",
          id: "1",
          method: "message/send",
          params: {
            message: {
              kind: "message",
              messageId: `m-${Date.now()}`,
              role: "user",
              contextId: callerSessionId,
              parts: [{ kind: "text", text: input || "hello" }],
              metadata: { workspace },
            },
          },
        });
        if (sent.error) throw new Error(`A2A ${sent.error.code}: ${sent.error.message}`);
        let task = sent.result!;
        push(`task ${task.id}  state=${task.status.state}`);

        if (task.status.state === "TASK_STATE_INPUT_REQUIRED") {
          const dataPart = (task.status.message?.parts ?? []).find((part) => part.kind === "data");
          const approvalId = String(dataPart?.data?.approvalId ?? "");
          if (approvalId) {
            setApprovalId(approvalId);
            push(`approval_request  approvalId=${approvalId}  decision=${decision}`);
            await resolveApproval(callerSessionId, approvalId, decision);
            push(`审批已提交，等待任务继续…`);
          }
        }

        const terminal = new Set([
          "TASK_STATE_COMPLETED",
          "TASK_STATE_FAILED",
          "TASK_STATE_CANCELED",
        ]);
        for (let attempt = 0; attempt < 60 && !terminal.has(task.status.state); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          const got = await a2aCall({
            jsonrpc: "2.0",
            id: "2",
            method: "tasks/get",
            params: { id: task.id },
          });
          if (got.error) throw new Error(`A2A ${got.error.code}: ${got.error.message}`);
          task = got.result!;
        }
        push(`终态 ${task.status.state}`);

        const text = (task.artifacts?.[0]?.parts ?? [])
          .filter((part) => part.kind === "text")
          .map((part) => String(part.text ?? ""))
          .join("");
        if (text) push(`artifact  ${text.slice(0, 60)}`);
      } else {
        push(`POST /v1/chat/completions  sessionId=${callerSessionId}`);
        setSessionId(callerSessionId);

        push(`SSE 读取中…`);
        await streamMessage({
          sessionId: callerSessionId,
          agent: agentId,
          workspace,
          input,
          onEvent: (event: GatewayEvent) => {
            if (event.type === "session_path") {
              push(`session_path  ${String(event.data.path)}`);
            } else if (event.type === "permission_request") {
              const approvalId = String(event.data.approvalId);
              setApprovalId(approvalId);
              push(`permission_request  approvalId=${approvalId}`);
              push(`POST /approvals  decision=${decision}`);
              void resolveApproval(callerSessionId, approvalId, decision)
                .then(() => push(`204 审批已提交`))
                .catch((err: Error) => push(`审批失败：${err.message}`));
            } else if (event.type === "message_delta") {
              push(`message_delta  ${String(event.data.text ?? "").slice(0, 40)}`);
            } else if (event.type === "tool_call") {
              push(`tool_call  ${String(event.data.title ?? "")}`);
            } else if (event.type === "turn_finished") {
              push(`turn_finished  stopReason=${String(event.data.stopReason ?? "")}`);
            }
          },
        });
      }

      push("流程结束。会话保持打开，可在会话页继续。");
      setRunningSessions((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
    }
  };

  // Keep a ref so the SSE callback can see the latest approval id.
  const approvalIdRef = useMemo(() => ({ current: null as string | null }), []);
  useEffect(() => {
    approvalIdRef.current = approvalId;
  }, [approvalId]);

  const cleanup = async () => {
    if (!sessionId) return;
    try {
      await interruptSession(sessionId);
      await fetch(`/v1/sessions/${sessionId}`, {
        method: "DELETE",
        headers: { "x-requested-with": "agent-gateway" },
      });
      setSessionId(null);
      setRunningSessions((n) => Math.max(0, n - 1));
      setLog((prev) => [...prev, "会话已关闭。"]);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="page api-page">
      {error && (
        <div className="alert danger" role="alert">
          <Info size={16} weight="fill" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <header className="page-header">
        <div>
          <span className="eyebrow">API CONSOLE</span>
          <h1>统一 Agent API</h1>
          <p>
            同一批本地 Agent，暴露两种标准协议：<code className="mono">OpenAI 兼容</code> 给
            SDK 与脚本，<code className="mono">A2A</code> 给其它 Agent 发现与委托。
            切换上方协议查看各自的调用方式。
          </p>
        </div>
        <div className="header-stats">
          <div className="stat-chip">
            <Cube size={15} aria-hidden="true" />
            <span className="mono">{activeAgents}</span> 可用 Agent
          </div>
          <div className="stat-chip">
            <ClockCounterClockwise size={15} aria-hidden="true" />
            <span className="mono">{runningSessions}</span> 活动会话
          </div>
          <div className="stat-chip">
            <Lock size={15} aria-hidden="true" />
            loopback only
          </div>
        </div>
      </header>

      <div className="api-layout">
        {/* ------- 左：请求构建器 ------- */}
        <section className="api-left">
          <div className="panel builder-panel">
            <div className="builder-head">
              <h2>
                <Wrench size={16} aria-hidden="true" />
                请求构建器
              </h2>
              <span className="mono muted small">
                {sessionId ? `session ${sessionId.slice(0, 12)}…` : "未建会话"}
              </span>
            </div>

            <div className="protocol-switch" role="tablist" aria-label="选择协议">
              <button
                role="tab"
                aria-selected={protocol === "openai"}
                onClick={() => setProtocol("openai")}
              >
                OpenAI 兼容
              </button>
              <button
                role="tab"
                aria-selected={protocol === "a2a"}
                onClick={() => setProtocol("a2a")}
              >
                A2A
              </button>
            </div>

            <p className="protocol-summary muted small">
              {protocol === "openai" ? (
                <>
                  <code className="mono">POST /v1/chat/completions</code> — 给 OpenAI SDK / LangChain
                  用。标准字段保持原义，扩展字段 agentId / sessionId / agentWorkspace。
                </>
              ) : (
                <>
                  <code className="mono">POST /agents/&#123;id&#125;/a2a</code> — 给其它 Agent
                  用。任务状态机 + Agent Card 发现；审批走
                  <code className="mono"> INPUT_REQUIRED</code> + extensions 约定。
                </>
              )}
            </p>

            <div className="step-rail" role="tablist" aria-label="API 调用步骤">
              {steps.map((s) => (
                <button
                  key={s.id}
                  role="tab"
                  aria-selected={s.id === activeStep}
                  className={`step-tab ${s.id === activeStep ? "active" : ""}`}
                  onClick={() => setActiveStep(s.id)}
                >
                  <span className={`method ${METHOD_COLOR[s.method]}`}>{s.method}</span>
                  <span className="step-tab-label">{s.label}</span>
                </button>
              ))}
            </div>

            <div className="builder-body">
              <div className="endpoint-line">
                <span className={`method ${METHOD_COLOR[step.method]}`}>{step.method}</span>
                <code className="mono">{step.path}</code>
                <button
                  className="icon-btn"
                  aria-label="复制请求路径"
                  title="复制请求路径"
                  onClick={() => void copy(urlOf(step), `url-${step.id}`)}
                >
                  {copied === `url-${step.id}` ? (
                    <Check size={15} aria-hidden="true" />
                  ) : (
                    <Copy size={15} aria-hidden="true" />
                  )}
                </button>
              </div>

              {(step.id === "message" || step.id === "a2a") && (
                <div className="builder-fields">
                  <label className="field">
                    <span className="field-label">{protocol === "openai" ? "agentId" : "agent（路径参数）"}</span>
                    <select
                      value={agentId}
                      onChange={(e) => setAgentId(e.target.value)}
                      aria-label="选择 Agent"
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id} disabled={a.state !== "ready"}>
                          {a.name} · {a.state}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">
                      {protocol === "openai" ? "agentWorkspace" : "metadata.workspace"}
                    </span>
                    <input
                      value={workspace}
                      onChange={(e) => setWorkspace(e.target.value)}
                      spellCheck={false}
                      aria-label="工作区路径"
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">input</span>
                    <textarea
                      value={input}
                      rows={2}
                      onChange={(e) => setInput(e.target.value)}
                      aria-label="消息内容"
                    />
                  </label>
                </div>
              )}
              {step.id === "approval" && (
                <div className="builder-fields">
                  <label className="field">
                    <span className="field-label">decision</span>
                    <input
                      className="mono"
                      value={decision}
                      onChange={(e) => setDecision(e.target.value)}
                      aria-label="审批选项"
                    />
                  </label>
                  <small className="field-hint">
                    可用值由 permission_request 事件给出，例如 allow_once / reject_once。
                  </small>
                </div>
              )}

              <p className="muted small builder-note">{step.note}</p>

              <div className="code-block full">
                <code>
                  <pre>{step.body || "（无请求体）"}</pre>
                </code>
              </div>

              <details className="resp-details">
                <summary>
                  <Code size={14} aria-hidden="true" />
                  响应示例
                </summary>
                <pre className="resp-pre">{step.response}</pre>
              </details>

              <div className="snippet-tabs">
                <button
                  className="tab"
                  onClick={() => void copy(urlOf(step), `copy-url-${step.id}`)}
                >
                  {copied === `copy-url-${step.id}` ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Copy size={14} aria-hidden="true" />
                  )}
                  复制 URL
                </button>
                {(
                  [
                    ["curl-sh", "curl (bash)", curlShOf],
                    ["curl-ps", "curl (PowerShell)", curlPsOf],
                  ] as const
                ).map(([lang, label, fn]) => (
                  <button
                    key={lang}
                    className="tab"
                    onClick={() => void copy(fn(step), `copy-${lang}-${step.id}`)}
                  >
                    {copied === `copy-${lang}-${step.id}` ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <Copy size={14} aria-hidden="true" />
                    )}
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="panel run-panel">
            <div className="builder-head">
              <h2>
                <Play size={16} weight="fill" aria-hidden="true" />
                实际执行
              </h2>
              <span className="mono muted small">
                {running ? "运行中…" : sessionId ? "会话已打开" : "空闲"}
              </span>
            </div>

            <div className="run-actions">
              <button
                className="btn primary"
                onClick={() => void runFlow()}
                disabled={running || !agentId}
              >
                <PaperPlaneTilt size={16} weight="fill" aria-hidden="true" />
                {running ? "执行中…" : "执行完整流程"}
              </button>
              {sessionId && (
                <button className="btn danger" onClick={() => void cleanup()}>
                  <Trash size={16} aria-hidden="true" />
                  关闭会话
                </button>
              )}
            </div>

            {log.length > 0 && (
              <div className="run-log mono" aria-live="polite">
                {log.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
            )}
            {log.length === 0 && (
              <p className="muted small">
                {protocol === "openai"
                  ? "用上面的参数向真实网关发起一次完整调用：建会话 → 发消息（含审批）→ 收结果。不会关闭会话，可在会话页继续。"
                  : "用上面的参数向真实网关发起一次 A2A 任务：message/send → INPUT_REQUIRED 时提交审批 → tasks/get 轮询到终态。不会关闭会话。"}
              </p>
            )}
          </div>
        </section>

        {/* ------- 右：Agent 作为 API 资源 ------- */}
        <section className="api-right">
          <div className="panel agents-api-panel">
            <div className="builder-head">
              <h2>
                <Robot size={16} aria-hidden="true" />
                Agent 资源
              </h2>
              <span className="mono muted small">GET /v1/agents</span>
            </div>
            <div className="agents-api-list">
              {agents.map((a) => (
                <button
                  key={a.id}
                  className={`agent-api-row ${a.id === agentId ? "active" : ""}`}
                  onClick={() => setAgentId(a.id)}
                >
                  <div className="agent-api-head">
                    <span className="mono">{a.id}</span>
                    <AgentStatusBadge state={a.state} />
                  </div>
                  <div className="agent-api-path mono truncate" title={a.path}>
                    {a.path ?? "—"}
                  </div>
                </button>
              ))}
              {agents.length === 0 && <p className="muted small">扫描中…</p>}
            </div>
            <div className="agent-api-note">
              <Keyhole size={14} aria-hidden="true" />
              <span className="small muted">
                每个 Agent 的调用方式完全一致；差异只在能力（resume / fork 等），见 Agents 页。
              </span>
            </div>
          </div>

          <div className="panel protocol-panel">
            <div className="builder-head">
              <h2>
                <ArrowsInCardinal size={16} aria-hidden="true" />
                协议要点
              </h2>
            </div>
            <ul className="protocol-list">
              {protocol === "openai" ? (
                <>
                  <li>
                    <ShieldCheck size={14} aria-hidden="true" />
                    审批是阻塞请求 —— 走带外端点或 <code className="mono">agentApproval</code> 策略
                  </li>
                  <li>
                    <Warning size={14} aria-hidden="true" />
                    工具轨迹被丢弃 —— 绝不映射为 <code className="mono">tool_calls</code>
                  </li>
                  <li>
                    <FloppyDisk size={14} aria-hidden="true" />
                    历史不匹配即新建 —— <code className="mono">X-Agent-Context-Mode: degraded</code>
                  </li>
                  <li>
                    <TerminalWindow size={14} aria-hidden="true" />
                    <code className="mono">temperature</code> 等 no-op 参数一律接受
                  </li>
                </>
              ) : (
                <>
                  <li>
                    <ShieldCheck size={14} aria-hidden="true" />
                    审批 = <code className="mono">INPUT_REQUIRED</code> + extensions 声明的
                    DataPart 约定
                  </li>
                  <li>
                    <Warning size={14} aria-hidden="true" />
                    断线用 <code className="mono">tasks/resubscribe</code> 续订
                  </li>
                  <li>
                    <FloppyDisk size={14} aria-hidden="true" />
                    任务持久化 —— 重启后 <code className="mono">tasks/get</code> 仍可用
                  </li>
                  <li>
                    <TerminalWindow size={14} aria-hidden="true" />
                    <code className="mono">A2A-Extensions</code> 头协商，未知扩展会被拒绝
                  </li>
                </>
              )}
            </ul>
          </div>
        </section>
      </div>
    </div>
  );
}
