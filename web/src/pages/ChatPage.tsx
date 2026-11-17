import {
  CaretDown,
  FolderOpen,
  HardDrives,
  Info,
  Plugs,
  Plus,
  Robot,
  ShieldCheck,
  X,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
  deleteSession,
  getAgents,
  getDoctor,
  getSessions,
  getTranscript,
  interruptSession,
  resolveApproval,
} from "../api/client";
import { streamMessage, subscribeEvents } from "../api/sse";
import { getConfig, setConfig } from "../api/client";
import { ConfigBar } from "../components/ConfigBar";
import { AgentStatusBadge, SessionStateBadge, SourceBadge } from "../components/AgentStatusBadge";
import { ApprovalDrawer } from "../components/ApprovalDrawer";
import { Composer } from "../components/Composer";
import { Timeline } from "../components/Timeline";
import { applyEvent, rebuild, type TimelineItem } from "../lib/timeline";
import type {
  AgentInfo,
  ApprovalOption,
  ApprovalRecord,
  GatewayEvent,
  SessionConfigOption,
  SessionMeta,
} from "../types";

export function ChatPage() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentId, setAgentId] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [session, setSession] = useState<SessionMeta | null>(null);
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approval, setApproval] = useState<ApprovalRecord | null>(null);
  const [activeOther, setActiveOther] = useState<SessionMeta | null>(null);
  const [configOptions, setConfigOptions] = useState<SessionConfigOption[]>([]);

  const sessionIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const subRef = useRef<AbortController | null>(null);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    void (async () => {
      try {
        const [list, doctor] = await Promise.all([getAgents(), getDoctor()]);
        setAgents(list);
        const ready = list.filter((agent) => agent.state === "ready");
        setAgentId(ready[0]?.id ?? list[0]?.id ?? "");
        setWorkspace(doctor.cwd ?? "");
        const sessions = await getSessions();
        const active = sessions.find((item) =>
          ["ready", "busy", "waiting_approval"].includes(item.state),
        );
        if (active) setActiveOther(active);
      } catch (err) {
        setError((err as Error).message);
      }
    })();

    return () => {
      abortRef.current?.abort();
      subRef.current?.abort();
    };
  }, []);

  const handleEvent = (event: GatewayEvent) => {
    if (event.seq > lastSeqRef.current) lastSeqRef.current = event.seq;
    setItems((prev) => applyEvent(prev, event));

    if (event.type === "permission_request") {
      const data = event.data;
      setApproval({
        id: String(data.approvalId),
        sessionId: sessionIdRef.current ?? "",
        turnId: event.turnId ?? "",
        toolCall: (data.toolCall ?? null) as ApprovalRecord["toolCall"],
        options: Array.isArray(data.options) ? (data.options as ApprovalOption[]) : [],
        createdAt: String(data.createdAt ?? ""),
        expiresAt: String(data.expiresAt ?? ""),
        state: "pending",
      });
    }

    if (event.type === "permission_resolved") {
      setApproval((prev) => (prev && prev.id === String(event.data.approvalId) ? null : prev));
    }

    if (event.type === "config_changed") {
      const updated = event.data.configOptions;
      if (Array.isArray(updated)) setConfigOptions(updated as SessionConfigOption[]);
    }

    if (event.type === "session_path") {
      // agent config options arrive with creation; fetch lazily after the turn
      const sessionId = sessionIdRef.current;
      if (String(event.data.path) === "created" && sessionId) {
        getConfig(sessionId).then(setConfigOptions).catch(() => setConfigOptions([]));
      }
    }

    if (event.type === "session_closed") setBusy(false);
  };

  const openTestSession = () => {
    setError(null);
    const id = `ui-test-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const meta: SessionMeta = {
      id,
      agentId,
      cwd: workspace,
      title: `${agentId} test`,
      state: "ready",
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
    setSession(meta);
    sessionIdRef.current = id;
    lastSeqRef.current = 0;
    setItems([]);
    setApproval(null);
    setActiveOther(null);
    setConfigOptions([]);
  };

  const send = async () => {
    const text = input.trim();
    if (!text || !session || busy) return;

    setInput("");
    setBusy(true);
    setError(null);
    setItems((prev) => [...prev, { kind: "user", text }]);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamMessage({
        sessionId: session.id,
        input: text,
        agent: session.agentId,
        workspace: session.cwd,
        afterSeq: lastSeqRef.current,
        onEvent: handleEvent,
        signal: controller.signal,
      });
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message);
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const decide = async (optionId: string) => {
    if (!session || !approval) return;
    try {
      await resolveApproval(session.id, approval.id, optionId);
      setApproval(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const interrupt = async () => {
    if (!session) return;
    try {
      await interruptSession(session.id);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const close = async () => {
    if (!session) return;
    subRef.current?.abort();
    abortRef.current?.abort();
    try {
      await deleteSession(session.id);
    } catch {
      /* the session may already be gone */
    }
    setSession(null);
    sessionIdRef.current = null;
    lastSeqRef.current = 0;
    setItems([]);
    setApproval(null);
    setConfigOptions([]);
    setBusy(false);
  };

  const attach = async (meta: SessionMeta) => {
    setError(null);
    try {
      const events = await getTranscript(meta.id);
      setItems(rebuild(events));
      setSession(meta);
      sessionIdRef.current = meta.id;
      setActiveOther(null);
      setConfigOptions([]);
      const last = events.length > 0 ? events[events.length - 1]!.seq : 0;
      lastSeqRef.current = last;
      const controller = new AbortController();
      subRef.current = controller;
      subscribeEvents(meta.id, last, handleEvent, controller.signal).catch(() => {
        /* stream ends when the page closes */
      });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleSetConfig = async (configId: string, value: string) => {
    if (!session) return;
    try {
      setConfigOptions(await setConfig(session.id, configId, value));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const discardOther = async () => {
    if (!activeOther) return;
    try {
      await deleteSession(activeOther.id);
      setActiveOther(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const selectedAgent = agents.find((agent) => agent.id === agentId);
  const agentName =
    agents.find((agent) => agent.id === (session?.agentId ?? agentId))?.name ??
    session?.agentId ??
    agentId;

  return (
    <div className="page">
      {error && (
        <div className="alert danger" role="alert">
          <Info size={16} weight="fill" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {!session && activeOther && (
        <div className="alert warning">
          <Info size={16} weight="fill" aria-hidden="true" />
          <div className="alert-body">
            <strong>检测到活动会话</strong>
            <span className="mono">{activeOther.id}</span>
            <span className="muted">（{activeOther.agentId}）</span>
          </div>
          <div className="alert-actions">
            <button className="btn secondary sm" onClick={() => void attach(activeOther)}>
              接入
            </button>
            <button className="btn ghost sm" onClick={() => void discardOther()}>
              丢弃
            </button>
          </div>
        </div>
      )}

      {!session && (
        <>
          <header className="page-header">
            <div>
              <span className="eyebrow">LIVE API TEST</span>
              <h1>连通性测试</h1>
              <p>
                用真实 Agent 走一遍完整 API 链路（建会话 → 消息 → 审批 → 结束），
                验证网关与各 Agent 的连通性。日常使用请通过 API 调用。
              </p>
            </div>
          </header>

          <div className="launch-grid">
            <section className="panel form-panel">
              <label className="field">
                <span className="field-label">Agent</span>
                <div className="control">
                  <Robot size={16} aria-hidden="true" className="control-icon" />
                  <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id} disabled={agent.state !== "ready"}>
                        {agent.name} · {agent.state}
                      </option>
                    ))}
                  </select>
                  <CaretDown size={14} aria-hidden="true" className="control-caret" />
                </div>
              </label>

              <label className="field">
                <span className="field-label">工作区</span>
                <div className="control">
                  <FolderOpen size={16} aria-hidden="true" className="control-icon" />
                  <input
                    value={workspace}
                    onChange={(event) => setWorkspace(event.target.value)}
                    placeholder="E:\dev\my-project"
                    spellCheck={false}
                  />
                </div>
                <small className="field-hint">绝对路径。Agent 会在此目录内读写文件。</small>
              </label>

              <button
                className="btn primary lg"
                onClick={openTestSession}
                disabled={!agentId || !workspace}
              >
                <Plus size={16} weight="bold" aria-hidden="true" />
                创建会话
              </button>
            </section>

            <aside className="panel agent-preview">
              <div className="preview-head">
                <span className="agent-avatar lg">
                  <Robot size={20} aria-hidden="true" />
                </span>
                <div>
                  <h2>{selectedAgent?.name ?? "选择一个 Agent"}</h2>
                  <div className="preview-meta">
                    {selectedAgent && <AgentStatusBadge state={selectedAgent.state} />}
                    {selectedAgent && <SourceBadge source={selectedAgent.source} />}
                  </div>
                </div>
              </div>
              <div className="preview-rows">
                <div>
                  <span className="muted">ID</span>
                  <code>{selectedAgent?.id ?? "—"}</code>
                </div>
                <div>
                  <span className="muted">可执行文件</span>
                  <code className="truncate" title={selectedAgent?.path ?? ""}>
                    {selectedAgent?.path ?? "—"}
                  </code>
                </div>
                <div>
                  <span className="muted">能力</span>
                  <div className="chips">
                    {Object.entries(selectedAgent?.capabilities ?? {})
                      .filter(([, value]) => value === true)
                      .slice(0, 4)
                      .map(([key]) => (
                        <span className="chip" key={key}>
                          {key}
                        </span>
                      ))}
                    {selectedAgent?.capabilities &&
                      Object.values(selectedAgent.capabilities).every((value) => value !== true) && (
                        <span className="chip muted">未声明</span>
                      )}
                  </div>
                </div>
              </div>
              <div className="preview-note">
                <ShieldCheck size={15} aria-hidden="true" />
                <span>所有写操作都需要你在审批抽屉中确认。</span>
              </div>
            </aside>
          </div>

          <div className="launch-footnotes">
            <div>
              <Plugs size={15} aria-hidden="true" />
              <span>ACP v1 统一协议</span>
            </div>
            <div>
              <ShieldCheck size={15} aria-hidden="true" />
              <span>写操作人工审批</span>
            </div>
            <div>
              <HardDrives size={15} aria-hidden="true" />
              <span>仅本机回环访问</span>
            </div>
          </div>
        </>
      )}

      {session && (
        <>
          <div className="session-header panel">
            <div className="session-identity">
              <span className="agent-avatar lg">
                <Robot size={20} aria-hidden="true" />
              </span>
              <div className="session-name-block">
                <div className="session-agent">{agentName}</div>
                <div className="session-path mono" title={session.cwd}>
                  {session.cwd}
                </div>
              </div>
            </div>
            <div className="session-state">
              <SessionStateBadge state={busy ? "busy" : "ready"} />
              <span className="session-id mono">{session.id}</span>
            </div>
            <button className="btn ghost sm" onClick={() => void close()}>
              <X size={15} aria-hidden="true" />
              结束测试
            </button>
          </div>

          <ConfigBar options={configOptions} onSet={(configId, value) => void handleSetConfig(configId, value)} />

          <div className="chat-layout">
            <section className="chat-main">
              <div className="panel timeline-wrap">
                {items.length === 0 ? (
                  <div className="empty-state">
                    <span className="empty-icon">
                      <Robot size={26} aria-hidden="true" />
                    </span>
                    <h3>会话已就绪</h3>
                    <p>输入一条消息验证完整链路。Agent 的思考、工具调用和文件改动会实时出现在这里。</p>
                  </div>
                ) : (
                  <Timeline items={items} />
                )}
              </div>
              <Composer
                value={input}
                onChange={setInput}
                onSend={() => void send()}
                busy={busy}
                onInterrupt={() => void interrupt()}
              />
            </section>

            <aside className="chat-rail">
              <div className="panel rail-card">
                <h3>会话信息</h3>
                <dl className="kv">
                  <div>
                    <dt>Agent</dt>
                    <dd>{agentName}</dd>
                  </div>
                  <div>
                    <dt>工作区</dt>
                    <dd className="mono truncate" title={session.cwd}>
                      {session.cwd}
                    </dd>
                  </div>
                  <div>
                    <dt>状态</dt>
                    <dd>{busy ? "运行中" : "就绪"}</dd>
                  </div>
                  <div>
                    <dt>待审批</dt>
                    <dd>{approval ? "1 项" : "无"}</dd>
                  </div>
                </dl>
              </div>
              <div className="panel rail-card rail-hint">
                <h3>
                  <ShieldCheck size={15} aria-hidden="true" />
                  审批规则
                </h3>
                <p>写文件、执行命令等操作会暂停并请求确认。超时或断开连接时按拒绝处理。</p>
              </div>
            </aside>
          </div>

          {approval && (
            <ApprovalDrawer
              approval={approval}
              onDecide={(optionId) => void decide(optionId)}
              onCancel={() => void decide("cancelled")}
            />
          )}
        </>
      )}
    </div>
  );
}
