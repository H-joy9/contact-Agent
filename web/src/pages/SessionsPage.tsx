import {
  ArrowClockwise,
  CaretDown,
  ClockCounterClockwise,
  Eye,
  Power,
  Robot,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import {
  closeLiveSession,
  deleteSession,
  getAgents,
  getSessions,
  getTranscript,
} from "../api/client";
import { SessionStateBadge } from "../components/AgentStatusBadge";
import { Timeline } from "../components/Timeline";
import { ToastHost, useToasts } from "../components/Toast";
import { rebuild } from "../lib/timeline";
import type { AgentInfo, GatewayEvent, SessionMeta } from "../types";

type Filter = "all" | "active" | "closed";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "active", label: "活跃" },
  { id: "closed", label: "已结束" },
];

const ACTIVE = new Set(["ready", "busy", "waiting_approval", "starting"]);

export function SessionsPage() {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [viewing, setViewing] = useState<{ id: string; events: GatewayEvent[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [loading, setLoading] = useState(false);
  const { toasts, notify, dismiss } = useToasts();

  // Only ready agents are offered as filter options — listing all 45 catalog
  // entries would bury the ones that can actually run sessions.
  const readyAgents = useMemo(
    () => agents.filter((agent) => agent.state === "ready"),
    [agents],
  );

  const load = async () => {
    setLoading(true);
    try {
      const [sessionList, agentList] = await Promise.all([getSessions(), getAgents()]);
      setSessions(sessionList);
      setAgents(agentList);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!viewing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setViewing(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewing]);

  const filtered = useMemo(
    () =>
      sessions.filter((session) => {
        const matchesState =
          filter === "all"
            ? true
            : filter === "active"
              ? ACTIVE.has(session.state)
              : !ACTIVE.has(session.state);
        const matchesAgent = agentFilter === "all" || session.agentId === agentFilter;
        return matchesState && matchesAgent;
      }),
    [sessions, filter, agentFilter],
  );

  const view = async (id: string) => {
    try {
      // Latest events first: a head read shows a long session's oldest turn.
      setViewing({ id, events: await getTranscript(id, { limit: 500, tail: true }) });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  // The row's meta carries the runtime facts the transcript cannot: which agent
  // ran it and which model it was actually using.
  const viewingMeta = viewing
    ? (sessions.find((session) => session.id === viewing.id) ?? null)
    : null;

  // Records written before the model field existed still carry it in their
  // transcript: the last `config_changed` for the model option is the truth.
  const recordedModel = useMemo(() => {
    if (!viewing) return undefined;
    for (let i = viewing.events.length - 1; i >= 0; i -= 1) {
      const event = viewing.events[i];
      if (
        event?.type === "config_changed" &&
        event.data?.configId === "model" &&
        typeof event.data?.value === "string"
      ) {
        return String(event.data.value);
      }
    }
    return undefined;
  }, [viewing]);

  const viewingModel = viewingMeta?.model ?? recordedModel;

  const remove = async (id: string) => {
    try {
      await deleteSession(id);
      if (viewing?.id === id) setViewing(null);
      notify("success", `已删除会话记录 ${id}`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  // Stop the agent process but keep the archive (DELETE on a live session does
  // the same, but the trash icon should not be the only way to do it).
  const stopProcess = async (id: string) => {
    try {
      await closeLiveSession(id);
      notify("success", `已关闭 ${id} 的 Agent 进程`);
      await load();
    } catch (err) {
      notify("error", (err as Error).message);
    }
  };

  return (
    <div className="page">
      {error && (
        <div className="alert danger" role="alert">
          <span>{error}</span>
        </div>
      )}

      <header className="page-header">
        <div>
          <span className="eyebrow">SESSION ARCHIVE</span>
          <h1>历史会话</h1>
          <p>本机保存的会话记录。可查看完整 transcript，支持时也可以恢复上下文。</p>
        </div>
        <button className="btn secondary" onClick={() => void load()} disabled={loading}>
          <ArrowClockwise size={16} className={loading ? "spin" : ""} aria-hidden="true" />
          刷新
        </button>
      </header>

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="筛选会话">
          {FILTERS.map((item) => (
            <button
              key={item.id}
              className={`segment ${filter === item.id ? "active" : ""}`}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <label className="field agent-filter">
          <div className="control">
            <Robot size={14} aria-hidden="true" className="control-icon" />
            <select
              value={agentFilter}
              onChange={(event) => setAgentFilter(event.target.value)}
              aria-label="按 Agent 筛选会话"
            >
              <option value="all">全部 Agent</option>
              {readyAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} · {agent.id}
                </option>
              ))}
            </select>
            <CaretDown size={12} aria-hidden="true" className="control-caret" />
          </div>
        </label>
        <span className="muted small">
          {filtered.length} / {sessions.length} 个会话
        </span>
      </div>

      <div className="panel table-panel">
        <table className="sessions">
          <thead>
            <tr>
              <th>会话</th>
              <th>Agent</th>
              <th>模型</th>
              <th>状态</th>
              <th>工作区</th>
              <th>最近活动</th>
              <th aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {filtered.map((session) => (
              <tr key={session.id}>
                <td>
                  <code className="session-id">{session.id}</code>
                  {session.title && <div className="cell-sub">{session.title}</div>}
                </td>
                <td className="mono">{session.agentId}</td>
                <td className="truncate" title={session.model ?? "该会话未记录模型"}>
                  {session.model ? (
                    <span className="mono small">{session.model}</span>
                  ) : (
                    <span className="muted small">—</span>
                  )}
                </td>
                <td>
                  <SessionStateBadge state={session.state} />
                  {session.state === "dead" && (
                    <div className="cell-sub">发消息即恢复</div>
                  )}
                </td>
                <td className="truncate" title={session.cwd}>
                  <span className="mono small">{session.cwd}</span>
                </td>
                <td className="muted small">
                  {new Date(session.lastActivity).toLocaleString()}
                </td>
                <td>
                  <div className="row-actions">
                    <button
                      className="icon-btn"
                      aria-label={`查看会话 ${session.id}`}
                      title="查看"
                      onClick={() => void view(session.id)}
                    >
                      <Eye size={16} aria-hidden="true" />
                    </button>
                    <button
                      className="icon-btn"
                      aria-label={`关闭 ${session.id} 的 Agent 进程`}
                      title={
                        session.live
                          ? "关闭 Agent 进程（保留会话记录）"
                          : "该会话当前未占用 Agent 进程"
                      }
                      disabled={!session.live}
                      onClick={() => void stopProcess(session.id)}
                    >
                      <Power size={16} aria-hidden="true" />
                    </button>
                    <button
                      className="icon-btn danger"
                      aria-label={`删除会话 ${session.id}`}
                      title="删除记录"
                      onClick={() => void remove(session.id)}
                    >
                      <Trash size={16} aria-hidden="true" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}

            {filtered.length === 0 && (
              <tr>
                <td colSpan={7}>
                  <div className="empty-state compact">
                    <ClockCounterClockwise size={22} aria-hidden="true" />
                    <p>暂无会话</p>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {viewing && (
        <div className="modal-backdrop" onMouseDown={() => setViewing(null)}>
          <section
            className="session-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="session-modal-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header className="modal-head">
              <div className="modal-id">
                <span className="modal-icon" aria-hidden="true">
                  <ClockCounterClockwise size={20} />
                </span>
                <div className="modal-title">
                  <span className="eyebrow">TRANSCRIPT</span>
                  <h2 id="session-modal-title">会话记录</h2>
                  <code className="mono muted">{viewing.id}</code>
                </div>
              </div>
              <button
                className="icon-btn"
                onClick={() => setViewing(null)}
                aria-label="关闭会话记录"
                autoFocus
              >
                <X size={18} aria-hidden="true" />
              </button>
            </header>

            {viewingMeta && (
              <dl className="session-meta">
                <div>
                  <dt>Agent</dt>
                  <dd className="mono">{viewingMeta.agentId}</dd>
                </div>
                <div>
                  <dt>模型</dt>
                  <dd
                    className="mono"
                    title={
                      viewingMeta.model
                        ? viewingMeta.model
                        : recordedModel
                          ? `${recordedModel}（来自 transcript 的配置变更记录）`
                          : "该会话未记录模型"
                    }
                  >
                    {viewingModel ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>
                    <SessionStateBadge state={viewingMeta.state} />
                  </dd>
                </div>
                <div>
                  <dt>工作区</dt>
                  <dd className="mono truncate" title={viewingMeta.cwd}>
                    {viewingMeta.cwd}
                  </dd>
                </div>
                <div>
                  <dt>创建</dt>
                  <dd>{new Date(viewingMeta.createdAt).toLocaleString()}</dd>
                </div>
                <div>
                  <dt>最近活动</dt>
                  <dd>{new Date(viewingMeta.lastActivity).toLocaleString()}</dd>
                </div>
              </dl>
            )}

            <div className="modal-body">
              {viewing.events.length === 0 ? (
                <div className="empty-state compact">
                  <p>该会话没有记录。</p>
                </div>
              ) : (
                <Timeline items={rebuild(viewing.events)} />
              )}
            </div>

            <footer className="modal-foot">
              <span className="muted small">
                只读视图 · 数据来自本机 transcript
                {viewingMeta?.live ? " · 会话正在运行" : ""}
              </span>
              <div className="modal-foot-actions">
                {viewingMeta && (
                  <button
                    className="btn secondary"
                    onClick={() => void stopProcess(viewingMeta.id)}
                    disabled={!viewingMeta.live}
                    title={
                      viewingMeta.live
                        ? "关闭 Agent 进程（保留会话记录）"
                        : "该会话当前未占用 Agent 进程"
                    }
                  >
                    <Power size={15} aria-hidden="true" />
                    关闭 Agent 进程
                  </button>
                )}
                <button className="btn secondary" onClick={() => setViewing(null)}>
                  关闭
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}

      <ToastHost toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
