import {
  ArrowClockwise,
  CaretDown,
  ClockCounterClockwise,
  Eye,
  Play,
  Robot,
  Trash,
  X,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { deleteSession, getAgents, getSessions, getTranscript } from "../api/client";
import { SessionStateBadge } from "../components/AgentStatusBadge";
import { Timeline } from "../components/Timeline";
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

  const remove = async (id: string) => {
    try {
      await deleteSession(id);
      if (viewing?.id === id) setViewing(null);
      await load();
    } catch (err) {
      setError((err as Error).message);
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
                <td>
                  <SessionStateBadge state={session.state} />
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
                    {session.state === "dead" && (
                      <span
                        className="muted small"
                        title="发送下一条消息时自动恢复（session/load）"
                      >
                        发消息即恢复
                      </span>
                    )}
                    <button
                      className="icon-btn danger"
                      aria-label={`删除会话 ${session.id}`}
                      title="删除"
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
                <td colSpan={6}>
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
        <div className="drawer-backdrop" onMouseDown={() => setViewing(null)}>
          <aside
            className="transcript-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="transcript-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="drawer-head">
              <div>
                <span className="eyebrow">TRANSCRIPT</span>
                <h2 id="transcript-title">会话记录</h2>
                <code className="mono muted">{viewing.id}</code>
              </div>
              <button className="icon-btn" onClick={() => setViewing(null)} aria-label="关闭记录">
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="drawer-body">
              {viewing.events.length === 0 ? (
                <div className="empty-state compact">
                  <p>该会话没有记录。</p>
                </div>
              ) : (
                <Timeline items={rebuild(viewing.events)} />
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
