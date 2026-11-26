import {
  ArrowClockwise,
  ArrowsInCardinal,
  CaretDown,
  CaretUp,
  Check,
  ClockCounterClockwise,
  Code,
  Copy,
  Cube,
  FloppyDisk,
  FolderOpen,
  Info,
  Keyhole,
  LinkBreak,
  Lock,
  MagnifyingGlass,
  PaperPlaneTilt,
  Play,
  PushPin,
  Robot,
  ShieldCheck,
  TerminalWindow,
  Trash,
  Warning,
  Wrench,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  getAgents,
  getLastTurn,
  getModels,
  getSessions,
  getSettings,
  getTranscript,
  interruptSession,
  patchSettings,
  refreshAgentModels,
  resolveApproval,
  type ApprovalMode,
} from "../api/client";
import { streamMessage } from "../api/sse";
import type { AgentInfo, ApprovalOption, GatewayEvent, ModelInfo, SessionMeta } from "../types";
import { AgentStatusBadge } from "../components/AgentStatusBadge";
import { ApprovalModeSelect } from "../components/ApprovalModeSelect";
import { Picker, type PickerOption } from "../components/Picker";
import { Splitter } from "../components/Splitter";
import { LIMITS, defaultSizes, loadSizes, saveSizes, type PaneSizes } from "../lib/layout";
import {
  type OrderMap,
  byUserOrder,
  edges as orderEdges,
  isOrdered,
  loadOrder,
  moveDown,
  moveUp,
  pin,
  saveOrder,
  unpin,
} from "../lib/agentOrder";

const STATE_LABEL: Record<string, string> = {
  ready: "可用",
  unknown: "未验证",
  not_installed: "未安装",
  unsupported: "未适配",
};

const SOURCE_LABEL: Record<string, string> = {
  native: "原生",
  adapter: "适配器",
};

/** What the caller of the API actually receives, kept for the response view. */
interface ApiResponseView {
  protocol: "openai" | "a2a";
  status: number;
  durationMs: number | null;
  /** Aggregated JSON payload (chat.completion object or A2A task). */
  payload: unknown;
  /** Raw wire frames, for copy/paste debugging. */
  frames: Record<string, unknown>[];
}

/** Rebuilds the non-streaming shape from a streamed chunk list. */
function aggregateCompletion(
  chunks: Record<string, unknown>[],
): Record<string, unknown> {
  let content = "";
  let reasoning = "";
  let id = "";
  let model = "";
  let usage: unknown;
  let finish = "stop";

  for (const chunk of chunks) {
    if (typeof chunk.id === "string" && !id) id = chunk.id;
    if (typeof chunk.model === "string" && !model) model = chunk.model;
    if (chunk.usage) usage = chunk.usage;
    const choice = (chunk.choices as Record<string, unknown>[] | undefined)?.[0];
    if (!choice) continue;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
  }

  return {
    id,
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: finish,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Rebuilds the console ledger from persisted events, in the same vocabulary
 * the live run uses (`▸` delta segments, tool_call / permission lines).
 * Used when loading a session so the console shows the full history instead
 * of a lossy summary.
 */
function buildReplayLog(events: GatewayEvent[], opts: { truncated: boolean }): string[] {
  const lines: string[] = [];
  let turnNo = 0;
  let segment = ""; // accumulated assistant text of the current run
  const flush = () => {
    if (segment) lines.push(`▸ ${segment}`);
    segment = "";
  };

  for (const e of events) {
    if (e.type === "turn_started") {
      flush();
      turnNo += 1;
      const prompt = typeof e.data?.input === "string" ? e.data.input : "";
      lines.push("");
      lines.push(`⏮ 第 ${turnNo} 轮${prompt ? `  ${prompt}` : ""}`);
      continue;
    }
    if (e.type === "message_delta") {
      segment += String(e.data?.text ?? "");
      continue;
    }
    if (e.type === "tool_call") {
      flush();
      lines.push(`tool_call  ${String(e.data?.title ?? "")}`);
      continue;
    }
    if (e.type === "permission_request") {
      flush();
      const toolCall = e.data?.toolCall as { title?: unknown } | undefined;
      lines.push(`permission_request  ${String(toolCall?.title ?? "")}`);
      continue;
    }
    if (e.type === "permission_resolved") {
      flush();
      const decision = String(e.data?.decision ?? "");
      lines.push(`204 审批已提交（${decision}）`);
      continue;
    }
    if (e.type === "turn_finished") {
      flush();
      lines.push(`turn_finished  stopReason=${String(e.data?.stopReason ?? "")}`);
      continue;
    }
    // usage / tool_call_update / error are intentionally not part of the live
    // console vocabulary; replay stays faithful to what the user saw.
  }
  flush();

  if (opts.truncated) {
    lines.unshift("…（更早的事件已省略，仅显示最近的记录）");
  }
  return lines;
}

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

/** Console ledger cap: enough history to review, without unbounded growth. */
const MAX_LOG_LINES = 500;

/** Short console label for a session id. */
function callerSessionIdLabel(id: string | null): string {
  return id ? id.slice(0, 18) : "—";
}

export function ApiConsolePage() {
  const [protocol, setProtocol] = useState<"openai" | "a2a">("openai");
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentId, setAgentId] = useState("");
  const [workspace, setWorkspace] = useState("E:\\dev\\my-project");
  const [input, setInput] = useState("总结这个仓库的 README");
  const [decision, setDecision] = useState("allow_once");
  // Empty means "don't send one": the agent keeps its own default model.
  const [model, setModel] = useState("");
  // Models observed from real sessions, per agent. The gateway only reports
  // what agents advertised, so this list fills in as sessions are opened.
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [modelNote, setModelNote] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copiedSessionId, setCopiedSessionId] = useState(false);

  const [activeAgents, setActiveAgents] = useState(0);
  const [runningSessions, setRunningSessions] = useState(0);
  const [sizes, setSizes] = useState<PaneSizes>(() => loadSizes());
  const [lastResponse, setLastResponse] = useState<ApiResponseView | null>(null);
  const [agentQuery, setAgentQuery] = useState("");
  const [showOthers, setShowOthers] = useState(false);
  const [lastSession, setLastSession] = useState<SessionMeta | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  // Gateway-wide approval policy (persisted server-side, applies to external
  // OpenAI / A2A callers; console runs always demonstrate the ask flow).
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  // User-defined ordering of the agent list (pin / move up / move down).
  const [order, setOrder] = useState<OrderMap>(() => loadOrder());
  // Auto-scroll the console ledger to the newest line on every append.
  const consoleBodyRef = useRef<HTMLPreElement | null>(null);
  useEffect(() => {
    const el = consoleBodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log]);

  useEffect(() => {
    saveSizes(sizes);
  }, [sizes]);

  useEffect(() => {
    void getSettings()
      .then((settings) => setApprovalMode(settings.defaultApproval))
      .catch(() => {
        /* keep the ask default when settings are unavailable */
      });
  }, []);

  const changeApprovalMode = async (mode: ApprovalMode): Promise<void> => {
    setApprovalMode(mode);
    try {
      const settings = await patchSettings({ defaultApproval: mode });
      setApprovalMode(settings.defaultApproval);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  // Selecting an unavailable agent must reveal the collapsed group.
  useEffect(() => {
    const current = agents.find((a) => a.id === agentId);
    if (current && current.state !== "ready") setShowOthers(true);
  }, [agentId, agents]);

  const setPane = <K extends keyof PaneSizes>(key: K, value: PaneSizes[K]): void => {
    setSizes((prev) => ({ ...prev, [key]: value }));
  };

  // Most recent session of the currently selected agent — the「载入上次会话」
  // target. No state filter: `closed` only means "not currently live"; its
  // transcript is intact and the gateway resumes it via session/load (the
  // list is already sorted by lastActivity desc). Agent-scoped by design —
  // cross-agent reuse is rejected by the gateway (409).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const sessions = await getSessions();
        if (cancelled) return;
        setLastSession(sessions.find((s) => s.agentId === agentId) ?? null);
      } catch {
        if (!cancelled) setLastSession(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, runningSessions]);

  // Load the last session for the current agent: adopt its id, replay the
  // persisted console ledger, and rebuild the final turn's response.
  const loadLastSession = async () => {
    if (!lastSession || loadingSession || running) return;
    setLoadingSession(true);
    setError(null);
    try {
      // Two views of the same transcript: the final turn (for the response
      // pane) and a recent window (for the full console replay).
      const [{ events: turn }, history] = await Promise.all([
        getLastTurn(lastSession.id),
        getTranscript(lastSession.id, { limit: 2000, tail: true }),
      ]);
      setSessionId(lastSession.id);
      adoptedRef.current = true; // next「执行」continues on this transcript
      setApprovalId(null);

      // Rebuild the same aggregate the live stream would have produced.
      let content = "";
      let reasoning = "";
      let stopReason: unknown = "stop";
      let durationMs: number | null = null;
      let usage: unknown;
      const toolCalls: Record<string, unknown>[] = [];
      for (const e of turn) {
        const text = typeof e.data?.text === "string" ? e.data.text : "";
        if (e.type === "message_delta") content += text;
        else if (e.type === "thought_delta") reasoning += text;
        else if (e.type === "tool_call") {
          toolCalls.push({
            id: e.data?.toolCallId ?? "",
            title: e.data?.title ?? "",
            kind: e.data?.toolKind ?? "",
            status: e.data?.status ?? "",
          });
        } else if (e.type === "turn_finished") {
          stopReason = e.data?.stopReason ?? stopReason;
          durationMs = typeof e.data?.durationMs === "number" ? (e.data.durationMs as number) : null;
        } else if (e.type === "usage") {
          usage = {
            input_tokens: e.data?.inputTokens ?? null,
            output_tokens: e.data?.outputTokens ?? null,
            total_tokens: e.data?.used ?? null,
          };
        }
      }

      // Console: full replay of the persisted events, same vocabulary as the
      // live run. Truncation (windowed tail) is called out explicitly.
      const truncated = history.length > 0 && (history[0]?.seq ?? 1) > 1;
      const replay = buildReplayLog(history, { truncated });
      setLog([
        `↩ 载入历史 ${lastSession.id}（agent=${lastSession.agentId}，${history.length} 条事件）`,
        ...replay,
        `↩ 载入完成。直接点「执行」即可在此会话上继续对话。`,
      ]);

      setLastResponse({
        protocol: "openai",
        status: 200,
        durationMs,
        payload: {
          id: `replay-${lastSession.id}`,
          object: "chat.completion",
          model: lastSession.agentId,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: content.trim(),
                ...(reasoning.trim() ? { reasoning_content: reasoning.trim() } : {}),
              },
              finish_reason: stopReason === "end_turn" ? "stop" : stopReason,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
          ],
          ...(usage ? { usage } : {}),
        },
        frames: [],
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingSession(false);
    }
  };

  useEffect(() => {
    void (async () => {
      try {
        const [list, sessions, observed] = await Promise.all([
          getAgents(),
          getSessions(),
          // Not fatal: an unobserved agent simply has no model list yet.
          getModels().catch(() => [] as ModelInfo[]),
        ]);
        setAgents(list);
        setModels(observed);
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

  // Only models this agent actually advertised are selectable; anything else
  // would be rejected by the gateway (model_not_found / model_switch_unsupported).
  const agentModels = useMemo(
    () => models.filter((item) => item.owned_by === agentId).map((item) => item.id),
    [models, agentId],
  );

  // Switching agents can invalidate the choice — fall back to the agent default.
  useEffect(() => {
    if (model && !agentModels.includes(model)) setModel("");
  }, [agentModels, model]);

  // Ready agents first; the rest stay visible but disabled so the list still
  // answers "what else exists?" without tempting an unusable selection.
  const agentPickerOptions = useMemo<PickerOption[]>(
    () =>
      [...agents]
        .sort((a, b) => Number(b.state === "ready") - Number(a.state === "ready"))
        .map((agent) => ({
          value: agent.id,
          label: agent.name,
          description: agent.id,
          group: agent.state === "ready" ? "可用" : "未就绪",
          disabled: agent.state !== "ready",
          badge: STATE_LABEL[agent.state] ?? agent.state,
          tone: agent.state === "ready" ? ("ok" as const) : ("muted" as const),
        })),
    [agents],
  );

  // `provider/model` ids are split so the provider becomes a quiet group
  // heading instead of repeating on every row; the trigger keeps the full id.
  const modelPickerOptions = useMemo<PickerOption[]>(() => {
    const items: PickerOption[] = [
      {
        value: "",
        label: "默认（Agent 自选）",
        description: "不下发模型设置，由 Agent 使用自身默认值",
        triggerLabel: "默认（Agent 自选）",
        // Chinese text must not inherit the mono stack — see PickerOption.mono.
        mono: false,
      },
    ];
    for (const id of agentModels) {
      const slash = id.indexOf("/");
      const namespaced = slash > 0;
      items.push({
        value: id,
        label: namespaced ? id.slice(slash + 1) : id,
        group: namespaced ? id.slice(0, slash) : "内置",
        triggerLabel: id,
      });
    }
    return items;
  }, [agentModels]);

  useEffect(() => {
    setModelNote(null);
  }, [agentId]);

  /**
   * Manual refresh: the dropdown otherwise only shows what the cache already
   * knows. The gateway reuses a live session when there is one and only falls
   * back to spawning a throwaway ACP session.
   */
  const refreshModels = async (): Promise<void> => {
    if (!agentId) return;
    setRefreshingModels(true);
    setModelNote(null);
    try {
      const result = await refreshAgentModels(agentId);
      setModels(await getModels());
      setModelNote(
        result.models.length > 0
          ? `已获取 ${result.models.length} 个模型（${
              result.source === "live" ? "活跃会话" : "ACP 探针"
            }）`
          : "该 Agent 未声明模型配置项",
      );
    } catch (err) {
      setModelNote(`获取失败：${(err as Error).message}`);
    } finally {
      setRefreshingModels(false);
    }
  };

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
          ...(model ? { model } : {}),
          messages: [{ role: "user", content: input || "<text>" }],
          stream: true,
        },
        null,
        2,
      ),
      note: "标准 OpenAI 接口：model 保持原义（选模型，不传则用 Agent 自身默认），扩展字段 agentId 选 Agent、sessionId 续接会话、agentWorkspace 指定工作区。stream=false 时返回标准 chat.completion 对象。",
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
              metadata: { workspace, ...(model ? { model } : {}) },
            },
          },
        },
        null,
        2,
      ),
      note: "A2A 端点。选模型走 metadata.model（A2A 标准无模型字段，不传则用 Agent 自身默认）。需要审批时任务停在 TASK_STATE_INPUT_REQUIRED，用同一 taskId 回发 approval_response 续跑；流式用 message/stream。",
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
  }, [protocol, agentId, workspace, input, decision, model]);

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

  const copySessionId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedSessionId(true);
      setTimeout(() => setCopiedSessionId(false), 1500);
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
    setSessionId(null);
    setApprovalId(null);
    // A run that starts without an adopted session creates a fresh one.
    adoptedRef.current = Boolean(sessionIdRef.current);
    if (!sessionIdRef.current) sessionIdRef.current = null;
    // Keep the console as a running ledger: don't clear it per turn — append a
    // turn header so consecutive runs scroll instead of wiping context.
    const inputSummary = (input || "<空>").replace(/\s+/g, " ").trim();
    const modelLabel = model ? `model=${model}` : "model=默认";
    const turnLabel = `${
      adoptedRef.current
        ? `▶ 执行  [续接 ${callerSessionIdLabel(sessionIdRef.current)}]`
        : "▶ 执行  [新会话]"
    }  ${inputSummary.slice(0, 60)}  ·  ${modelLabel}`;
    setLog((prev) => {
      const next = prev.length > 0 ? [...prev, ""] : prev;
      next.push(turnLabel);
      // Cap the ledger: keep the most recent lines.
      return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
    });
    // Text deltas arrive one token/phrase at a time; appending them keeps a reply
    // readable instead of printing one fragment per line.
    let openSegment = false;
    const push = (line: string) => {
      openSegment = false;
      setLog((prev) => {
        const next = [...prev, line];
        return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
      });
    };
    const appendDelta = (text: string) => {
      if (!text) return;
      if (!openSegment) {
        openSegment = true;
        setLog((prev) => {
          const next = [...prev, `▸ ${text}`];
          return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
        });
        return;
      }
      setLog((prev) => {
        if (prev.length === 0) return [`▸ ${text}`];
        const next = [...prev];
        next[next.length - 1] = `${next[next.length - 1] ?? ""}${text}`;
        return next;
      });
    };

    // Continue on the loaded session if one was adopted; otherwise start fresh.
    const callerSessionId =
      sessionIdRef.current ?? `api-console-${Date.now().toString(36)}`;
    try {
      if (protocol === "a2a") {
        const a2aCall = (payload: Record<string, unknown>): Promise<A2AResponse> =>
          api<A2AResponse>(`/agents/${agentId}/a2a`, {
            method: "POST",
            headers: { "a2a-extensions": "urn:agent-gateway:ext:approval:v1" },
            body: JSON.stringify(payload),
          });

        push(
          `POST /agents/${agentId}/a2a  message/send  contextId=${callerSessionId}${
            model ? `  metadata.model=${model}` : ""
          }`,
        );
        setSessionId(callerSessionId);
        const a2aStartedAt = performance.now();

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
              metadata: { workspace, ...(model ? { model } : {}) },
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

        setLastResponse({
          protocol: "a2a",
          status: 200,
          durationMs: Math.round(performance.now() - a2aStartedAt),
          payload: task,
          frames: [],
        });
      } else {
        push(
          `POST /v1/chat/completions  sessionId=${callerSessionId}${model ? `  model=${model}` : ""}`,
        );
        setSessionId(callerSessionId);

        push(`SSE 读取中…`);
        const startedAt = performance.now();
        const { chunks } = await streamMessage({
          sessionId: callerSessionId,
          agent: agentId,
          workspace,
          model: model || undefined,
          input,
          // Adopted sessions (载入上次会话 / previous run) have a transcript to
          // probe; a freshly generated id has none — skip the guaranteed-404.
          fresh: !adoptedRef.current,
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
              appendDelta(String(event.data.text ?? ""));
            } else if (event.type === "tool_call") {
              push(`tool_call  ${String(event.data.title ?? "")}`);
            } else if (event.type === "turn_finished") {
              push(`turn_finished  stopReason=${String(event.data.stopReason ?? "")}`);
            }
          },
        });

        setLastResponse({
          protocol: "openai",
          status: 200,
          durationMs: Math.round(performance.now() - startedAt),
          payload: aggregateCompletion(chunks),
          frames: chunks,
        });
      }

      push("流程结束。会话保持打开，可在会话页继续。");
      setRunningSessions((n) => n + 1);
      // No outline refresh here: the live output just appended IS this turn's
      // record. Re-summarizing would replace the console (setLog) and throw
      // away the full detail the user just watched scroll by. The loaded
      // outline stays on top as the history summary; new turns append below.
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRunning(false);
      // A new session is what makes an agent reveal its model list, so the
      // selector would otherwise stay empty until a page reload.
      void getModels()
        .then(setModels)
        .catch(() => {
          /* keep the previous list */
        });
    }
  };

  // Keep a ref so the SSE callback can see the latest approval id.
  const approvalIdRef = useMemo(() => ({ current: null as string | null }), []);
  // Mirror of the sessionId state for runFlow closures (SSE callbacks, polling).
  const sessionIdRef = useMemo(() => ({ current: null as string | null }), []);
  // Whether the current sessionId was adopted (载入上次会话) rather than freshly
  // generated this run — adopted sessions have a transcript worth probing.
  const adoptedRef = useMemo(() => ({ current: false }), []);
  useEffect(() => {
    approvalIdRef.current = approvalId;
  }, [approvalId]);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  // Detach without deleting: drop the adopted session binding but keep the
  // session itself alive (important when the session was loaded, not created).
  const detach = () => {
    setSessionId(null);
    setApprovalId(null);
    setLastResponse(null);
    setLog((prev) => [...prev, "↪ 已解除会话绑定（会话保留）。下一次「执行」将新建会话。"]);
  };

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

  const bodyLines = (step.body || "（无请求体）").split("\n").length;
  const gutter = Array.from({ length: Math.max(bodyLines, 6) }, (_, i) => i + 1).join("\n");
  const respBody = lastResponse ? JSON.stringify(lastResponse.payload, null, 2) : "";
  const respGutter = Array.from(
    { length: Math.max(respBody.split("\n").length, 6) },
    (_, i) => i + 1,
  ).join("\n");
  const readyCount = agents.filter((a) => a.state === "ready").length;
  const query = agentQuery.trim().toLowerCase();
  const STATE_RANK: Record<string, number> = {
    ready: 0,
    unknown: 1,
    not_installed: 2,
    unsupported: 3,
  };
  const visibleAgents = (query
    ? agents.filter((a) =>
        [a.id, a.name, a.state, a.source ?? ""].some((v) =>
          String(v).toLowerCase().includes(query),
        ),
      )
    : agents
  )
    .slice()
    .sort(
      byUserOrder(order, (a, b) =>
        (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) ||
        a.id.localeCompare(b.id),
      ),
    );
  const installedAgents = visibleAgents.filter((a) => a.state === "ready");
  const otherAgents = visibleAgents.filter((a) => a.state !== "ready");
  // Searching or selecting an unavailable agent must reveal the collapsed group.
  const othersOpen = showOthers || query.length > 0;

  const applyOrder = (next: OrderMap): void => {
    setOrder(next);
    saveOrder(next);
  };

  const renderAgent = (a: AgentInfo) => {
    const pinned = isOrdered(order, a.id);
    const edge = orderEdges(order, a.id);
    return (
      <div
        key={a.id}
        className={`ctx-item-wrap ${pinned ? "pinned" : ""}`}
      >
        <button
          className={`ctx-item ${a.id === agentId ? "on" : ""} ${a.state !== "ready" ? "off" : ""}`}
          onClick={() => {
            if (a.id !== agentId) {
              // Sessions are agent-scoped: switching agents drops any adopted session.
              setAgentId(a.id);
              setSessionId(null);
              setLastResponse(null);
              setLog([]);
            }
          }}
          aria-pressed={a.id === agentId}
        >
          <span className="ctx-dot" aria-hidden="true" />
          <span className="ctx-meta">
            <span className="ctx-name">{a.id}</span>
            <span className="ctx-sub">
              {SOURCE_LABEL[a.source ?? ""] ?? a.source ?? "—"} ·{" "}
              {STATE_LABEL[a.state] ?? a.state}
            </span>
          </span>
          <span className="ctx-tag">{STATE_LABEL[a.state] ?? a.state}</span>
        </button>
        <span className="ctx-order" role="group" aria-label={`调整 ${a.id} 的排序`}>
          <button
            className="ctx-order-btn"
            onClick={() => applyOrder(pinned ? unpin(order, a.id) : pin(order, a.id))}
            title={pinned ? "取消置顶" : "置顶"}
            aria-label={pinned ? `取消置顶 ${a.id}` : `置顶 ${a.id}`}
          >
            {pinned ? <PushPin size={11} weight="fill" aria-hidden="true" /> : <PushPin size={11} aria-hidden="true" />}
          </button>
          {pinned && (
            <>
              <button
                className="ctx-order-btn"
                onClick={() => applyOrder(moveUp(order, a.id))}
                disabled={edge.top}
                title="上移"
                aria-label={`上移 ${a.id}`}
              >
                <CaretUp size={11} aria-hidden="true" />
              </button>
              <button
                className="ctx-order-btn"
                onClick={() => applyOrder(moveDown(order, a.id))}
                disabled={edge.bottom}
                title="下移"
                aria-label={`下移 ${a.id}`}
              >
                <CaretDown size={11} aria-hidden="true" />
              </button>
            </>
          )}
        </span>
      </div>
    );
  };

  return (
    <>
      <aside className="ctx" aria-label="Agent 列表" style={{ width: sizes.ctx }}>
        <div className="ctx-head">
          <div className="ctx-title">
            <h2>Agents</h2>
            <span className="count">
              {query ? `${visibleAgents.length}/${agents.length}` : `${readyCount} / ${agents.length}`}
            </span>
          </div>
          <div className="ctx-search">
            <MagnifyingGlass size={13} aria-hidden="true" />
            <input
              value={agentQuery}
              onChange={(e) => setAgentQuery(e.target.value)}
              placeholder="搜索 agent…"
              aria-label="搜索 agent"
              spellCheck={false}
            />
            {agentQuery && (
              <button
                className="ctx-search-clear"
                onClick={() => setAgentQuery("")}
                aria-label="清空搜索"
                title="清空搜索"
              >
                ×
              </button>
            )}
          </div>
        </div>
        <div className="ctx-body">
          {installedAgents.length > 0 && (
            <>
              <p className="ctx-group">
                已安装 <span>{installedAgents.length}</span>
              </p>
              {installedAgents.map(renderAgent)}
            </>
          )}

          {otherAgents.length > 0 && (
            <>
              <button
                className="ctx-group-toggle"
                onClick={() => setShowOthers((v) => !v)}
                aria-expanded={othersOpen}
                aria-controls="ctx-others"
                disabled={query.length > 0}
                title={query.length > 0 ? "搜索时自动展开" : undefined}
              >
                <span className="ctx-group-label">
                  未安装 <span>{otherAgents.length}</span>
                </span>
                <CaretDown
                  size={12}
                  weight="bold"
                  aria-hidden="true"
                  className={othersOpen ? "caret open" : "caret"}
                />
              </button>
              <div id="ctx-others" hidden={!othersOpen}>
                {otherAgents.map(renderAgent)}
              </div>
            </>
          )}

          {agents.length === 0 && <p className="muted small">扫描中…</p>}
          {agents.length > 0 && visibleAgents.length === 0 && (
            <p className="ctx-empty">没有匹配「{agentQuery}」的 Agent</p>
          )}
        </div>
        <div className="ctx-foot">
          <span className="k">session</span>
          <span className="v">{sessionId ? sessionId.slice(0, 12) : "—"}</span>
        </div>
      </aside>

      <Splitter
        orientation="vertical"
        value={sizes.ctx}
        min={LIMITS.ctx.min}
        max={LIMITS.ctx.max}
        onChange={(next) => setPane("ctx", next)}
        onReset={() => setPane("ctx", defaultSizes().ctx)}
        label="调整 Agent 列表宽度"
      />

      <div
        className="work"
        style={{
          gridTemplateRows: `48px minmax(0, ${sizes.request}fr) 7px minmax(0, ${
            1 - sizes.request
          }fr)`,
        }}
      >
        <div className="wtabs">
          <div className="wtab-group" role="tablist" aria-label="选择协议">
            <button
              role="tab"
              aria-selected={protocol === "openai"}
              className={`wtab ${protocol === "openai" ? "on" : ""}`}
              onClick={() => setProtocol("openai")}
            >
              OpenAI 兼容
            </button>
            <button
              role="tab"
              aria-selected={protocol === "a2a"}
              className={`wtab ${protocol === "a2a" ? "on" : ""}`}
              onClick={() => setProtocol("a2a")}
            >
              A2A
            </button>
          </div>
          <span className="spacer">
            <ApprovalModeSelect
              value={approvalMode}
              onChange={(mode) => void changeApprovalMode(mode)}
            />
            <span className="wtabs-sep" aria-hidden="true" />
            <span className="workspace" title={workspace}>
              <FolderOpen size={13} aria-hidden="true" />
              <span className="mono">{workspace}</span>
            </span>
            <button
              className="btn primary run-btn"
              onClick={() => void runFlow()}
              disabled={running || !agentId}
            >
              <PaperPlaneTilt size={15} weight="fill" aria-hidden="true" />
              {running ? "执行中…" : "执行"}
            </button>
          </span>
        </div>

        <div
          className="req"
          style={{ gridTemplateColumns: `${sizes.form}px 7px minmax(0, 1fr)` }}
        >
          <div className="req-form">
            {error && (
              <div className="alert danger" role="alert">
                <Info size={16} weight="fill" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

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

            {(step.id === "message" || step.id === "a2a") && (
              <div className="builder-fields">
                <div className="field">
                  <span className="field-label">
                    {protocol === "openai" ? "agentId" : "agent（路径参数）"}
                  </span>
                  <Picker
                    value={agentId}
                    options={agentPickerOptions}
                    onChange={setAgentId}
                    ariaLabel="选择 Agent"
                    searchPlaceholder="搜索 Agent 名称或 id…"
                    emptyLabel="没有匹配的 Agent"
                  />
                </div>
                <div className="field">
                  <div className="field-head">
                    <span className="field-label">
                      {protocol === "openai" ? "model" : "metadata.model"}
                    </span>
                    <button
                      type="button"
                      className="field-action"
                      onClick={() => void refreshModels()}
                      disabled={!agentId || refreshingModels}
                      title="重新读取该 Agent 当前声明的模型：优先复用活跃会话，否则启动一次临时 ACP 会话"
                    >
                      <ArrowClockwise
                        size={13}
                        className={refreshingModels ? "spin" : ""}
                        aria-hidden="true"
                      />
                      {refreshingModels ? "获取中…" : "获取模型"}
                    </button>
                  </div>
                  <Picker
                    value={model}
                    options={modelPickerOptions}
                    onChange={setModel}
                    ariaLabel="选择模型"
                    searchPlaceholder="搜索模型…"
                    emptyLabel="没有匹配的模型"
                    mono
                    searchable={modelPickerOptions.length >= 8}
                  />
                  {modelNote ? (
                    <small className="field-hint">{modelNote}</small>
                  ) : (
                    agentModels.length === 0 && (
                      <small className="field-hint">
                        缓存中没有该 Agent 的模型清单，可点「获取模型」实时探测。
                      </small>
                    )
                  )}
                </div>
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
                    rows={3}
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

            {sessionId && (
              <div className="run-actions">
                <button className="btn secondary sm" onClick={() => void detach()}>
                  <LinkBreak size={16} aria-hidden="true" />
                  解除绑定
                </button>
                <button className="btn danger" onClick={() => void cleanup()}>
                  <Trash size={16} aria-hidden="true" />
                  关闭会话
                </button>
              </div>
            )}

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

            <details className="resp-details">
              <summary>
                <Code size={14} aria-hidden="true" />
                响应示例
              </summary>
              <pre className="resp-pre">{step.response}</pre>
            </details>
          </div>

          <Splitter
            orientation="vertical"
            value={sizes.form}
            min={LIMITS.form.min}
            max={LIMITS.form.max}
            onChange={(next) => setPane("form", next)}
            onReset={() => setPane("form", defaultSizes().form)}
            label="调整表单宽度"
          />

          <div className="req-body">
            <div
              className="req-pane"
              style={{ flex: `0 0 ${Math.round(sizes.body * 100)}%` }}
            >
              <div className="minihead">
                <span className={`method ${METHOD_COLOR[step.method]}`}>{step.method}</span>
                <code>{step.path}</code>
                <span className="grow" />
                <span>{step.label}</span>
              </div>
              <div className="editor">
                <div className="gutter" aria-hidden="true">{gutter}</div>
                <pre>{step.body || "（无请求体）"}</pre>
              </div>
              <div className="curlbar" title={curlShOf(step)}>
                <b>curl</b>
                <span>{curlShOf(step)}</span>
              </div>
            </div>

            <Splitter
              orientation="horizontal"
              value={sizes.body}
              min={LIMITS.body.min}
              max={LIMITS.body.max}
              onChange={(next) => setPane("body", next)}
              onReset={() => setPane("body", defaultSizes().body)}
              label="调整请求与响应的比例"
              className="split-nested"
            />

            <div className="resp-pane">
              <div className="respmeta">
                {lastResponse && lastResponse.protocol === protocol ? (
                  <>
                    <span className="ok">{lastResponse.status} OK</span>
                    <span>
                      {lastResponse.protocol === "openai" ? "chat.completion" : "a2a task"}
                    </span>
                    <span>
                      {lastResponse.durationMs !== null
                        ? `${lastResponse.durationMs} ms`
                        : "复用会话"}
                    </span>
                    <span className="respmeta-right">
                      {lastResponse.frames.length > 0
                        ? `${lastResponse.frames.length} 个流式帧 → 已聚合`
                        : "JSON-RPC 结果"}
                    </span>
                  </>
                ) : (
                  <>
                    <span>响应</span>
                    <span className="respmeta-right">尚未发起请求</span>
                  </>
                )}
              </div>
              {lastResponse && lastResponse.protocol === protocol ? (
                <div className="editor">
                  <div className="gutter" aria-hidden="true">{respGutter}</div>
                  <pre>{respBody}</pre>
                </div>
              ) : (
                <div className="resphint">
                  <p>点击右上角「执行」发起一次调用</p>
                  <p className="muted">
                    调用完成后，这里会显示接口实际返回的完整内容
                    {protocol === "openai" ? "（流式帧已聚合为 chat.completion）" : "（A2A 任务对象）"}。
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        <Splitter
          orientation="horizontal"
          value={sizes.request}
          min={LIMITS.request.min}
          max={LIMITS.request.max}
          onChange={(next) => setPane("request", next)}
          onReset={() => setPane("request", defaultSizes().request)}
          label="调整请求与控制台高度"
        />

        <div className="console">
          <div className="console-head">
            <span className="status">
              <i aria-hidden="true" />
              {running ? "RUNNING" : sessionId ? "SESSION" : "IDLE"}
            </span>
            {sessionId && (
              <button
                className="console-copy-id"
                onClick={() => void copySessionId(sessionId)}
                title="点击复制 sessionId"
                aria-label={`复制 sessionId ${sessionId}`}
              >
                {copiedSessionId ? (
                  <>
                    <Check size={11} weight="bold" aria-hidden="true" /> 已复制
                  </>
                ) : (
                  <>
                    <Copy size={11} aria-hidden="true" /> {sessionId}
                  </>
                )}
              </button>
            )}
            <button
              className="console-load-last"
              onClick={() => void loadLastSession()}
              disabled={!lastSession || loadingSession || running}
              title={
                lastSession
                  ? `载入 ${lastSession.id} 的最后一轮内容，之后点「执行」可续接对话`
                  : `当前 Agent（${agentId || "—"}）还没有历史会话`
              }
              aria-label="载入上次会话"
            >
              <ClockCounterClockwise size={11} className={loadingSession ? "spin" : ""} aria-hidden="true" />
              {loadingSession ? "载入中…" : lastSession ? "载入上次会话" : "无历史会话"}
            </button>
            <span className="right">{running ? "执行中…" : `${log.length} 行输出`}</span>
          </div>
          <pre className="console-body" aria-live="polite" ref={consoleBodyRef}>
            {log.length > 0
              ? log.join("\n")
              : protocol === "openai"
                ? "// 用左侧参数发起一次完整调用：建会话 → 发消息（含审批）→ 收结果。\n// 不会关闭会话，可在历史页继续。"
                : "// A2A：message/send → INPUT_REQUIRED 时提交审批 → tasks/get 轮询到终态。\n// 不会关闭会话。"}
          </pre>
        </div>
      </div>
    </>
  );
}
