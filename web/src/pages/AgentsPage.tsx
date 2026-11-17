import {
  ArrowClockwise,
  Check,
  CheckCircle,
  Clock,
  Copy,
  MagnifyingGlass,
  Minus,
  Robot,
  TerminalWindow,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { getAgent, getAgents } from "../api/client";
import { AgentStatusBadge, SourceBadge } from "../components/AgentStatusBadge";
import { InvocationSnippet } from "../components/InvocationSnippet";
import type { AgentInfo } from "../types";

type Filter = "all" | "ready" | "not_installed" | "unsupported";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "ready", label: "可用" },
  { id: "not_installed", label: "未安装" },
  { id: "unsupported", label: "未适配" },
];

const STATE_LABELS: Record<string, string> = {
  ready: "可用",
  not_installed: "未安装",
  unsupported: "未适配",
  unknown: "未知",
};

const SOURCE_LABELS: Record<string, string> = {
  native: "原生",
  adapter: "适配器",
};

export function AgentsPage() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [copied, setCopied] = useState(false);

  const load = async (refresh = false) => {
    setLoading(true);
    try {
      setAgents(await getAgents(refresh));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const open = async (id: string) => {
    setSelected(id);
    setDetail(null);
    setCopied(false);
    try {
      setDetail(await getAgent(id));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return agents.filter((agent) => {
      const matchesFilter = filter === "all" || agent.state === filter;
      const matchesQuery =
        !query ||
        agent.id.toLowerCase().includes(query) ||
        agent.name.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  }, [agents, filter, search]);

  const copyLaunch = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard may be unavailable */
    }
  };

  const capabilities = Object.entries(detail?.capabilities ?? {}).filter(
    ([key]) => !Array.isArray(detail?.capabilities?.[key]),
  );

  return (
    <div className="page">
      {error && (
        <div className="alert danger" role="alert">
          <span>{error}</span>
        </div>
      )}

      <header className="page-header">
        <div>
          <span className="eyebrow">AGENT CATALOG</span>
          <h1>Agents</h1>
          <p>本机发现的编码 Agent。状态、能力与统一调用方式都在这里。</p>
        </div>
        <button className="btn secondary" onClick={() => void load(true)} disabled={loading}>
          <ArrowClockwise size={16} className={loading ? "spin" : ""} aria-hidden="true" />
          {loading ? "扫描中…" : "重新扫描"}
        </button>
      </header>

      <div className="agents-layout">
        <section className="panel agent-list">
          <div className="list-toolbar">
            <div className="search">
              <MagnifyingGlass size={15} aria-hidden="true" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索 Agent…"
                aria-label="搜索 Agent"
              />
            </div>
            <div className="filter-chips" role="group" aria-label="按状态筛选">
              {FILTERS.map((item) => (
                <button
                  key={item.id}
                  className={`chip-btn ${filter === item.id ? "active" : ""}`}
                  onClick={() => setFilter(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="agent-rows">
            {loading && agents.length === 0 && (
              <>
                <div className="skeleton-row" />
                <div className="skeleton-row" />
                <div className="skeleton-row" />
              </>
            )}

            {filtered.map((agent) => (
              <button
                key={agent.id}
                className={`agent-row ${selected === agent.id ? "active" : ""}`}
                onClick={() => void open(agent.id)}
              >
                <span className={`agent-avatar sm ${agent.state}`}>
                  <Robot size={15} aria-hidden="true" />
                </span>
                <span className="agent-row-text">
                  <span className="agent-name">{agent.name}</span>
                  <span className="agent-row-sub mono">{agent.id}</span>
                </span>
                <span className="agent-row-badges">
                  <AgentStatusBadge state={agent.state} />
                  <SourceBadge source={agent.source} />
                </span>
              </button>
            ))}

            {!loading && filtered.length === 0 && (
              <div className="empty-state compact">
                <MagnifyingGlass size={22} aria-hidden="true" />
                <p>没有匹配的 Agent</p>
              </div>
            )}
          </div>
        </section>

        <section className="panel agent-detail">
          {!detail && (
            <div className="empty-state">
              <span className="empty-icon">
                <Robot size={26} aria-hidden="true" />
              </span>
              <h3>选择一个 Agent</h3>
              <p>查看它的能力、启动命令，以及通过网关调用它的完整路径。</p>
            </div>
          )}

          {detail && (
            <>
              <div className="detail-head">
                <div className="detail-title">
                  <span className={`agent-avatar lg ${detail.state}`}>
                    <Robot size={20} aria-hidden="true" />
                  </span>
                  <div>
                    <h2>{detail.name}</h2>
                    <div className="detail-sub">
                      <code>{detail.id}</code>
                      <span className="sep">·</span>
                      <span className="muted">{detail.version ?? "version unknown"}</span>
                    </div>
                  </div>
                </div>
                <div className="badges">
                  <AgentStatusBadge state={detail.state} />
                  <SourceBadge source={detail.source} />
                  {detail.integrated && <span className="tag">已适配</span>}
                  {detail.discovered && <span className="tag">已发现</span>}
                </div>
              </div>

              {detail.lastError && (
                <div className="alert danger compact" role="alert">
                  <span>
                    <strong className="mono">{detail.lastError.code}</strong>{" "}
                    {detail.lastError.message}
                  </span>
                </div>
              )}

              <div className="stat-grid">
                <div className="stat">
                  <span className="stat-label">状态</span>
                  <span className="stat-value">{STATE_LABELS[detail.state] ?? detail.state}</span>
                </div>
                <div className="stat">
                  <span className="stat-label">来源</span>
                  <span className="stat-value">
                    {detail.source ? (SOURCE_LABELS[detail.source] ?? detail.source) : "—"}
                  </span>
                </div>
                <div className="stat">
                  <span className="stat-label">版本</span>
                  <span className="stat-value mono">{detail.version ?? "—"}</span>
                </div>
                <div className="stat">
                  <span className="stat-label">最近检查</span>
                  <span className="stat-value">
                    {new Date(detail.lastCheckedAt).toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="detail-section">
                <h3>
                  <TerminalWindow size={15} aria-hidden="true" />
                  启动命令
                </h3>
                <div className="code-block">
                  <code>
                    {detail.launchPreview ??
                      (detail.entry
                        ? [detail.entry.launch.bin ?? detail.entry.launch.package, ...(detail.entry.launch.args ?? [])]
                            .filter(Boolean)
                            .join(" ")
                        : "—")}
                  </code>
                  <button
                    className="icon-btn"
                    aria-label="复制启动命令"
                    onClick={() =>
                      void copyLaunch(
                        detail.launchPreview ??
                          [detail.entry?.launch.bin ?? detail.entry?.launch.package, ...(detail.entry?.launch.args ?? [])]
                            .filter(Boolean)
                            .join(" "),
                      )
                    }
                  >
                    {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                  </button>
                </div>
                <p className="muted small">
                  这是网关在本机拉起 Agent 的方式，不是对外 API。
                </p>
              </div>

              <div className="detail-section">
                <h3>能力</h3>
                {capabilities.length === 0 ? (
                  <p className="muted small">该 Agent 未声明能力。</p>
                ) : (
                  <div className="cap-grid">
                    {capabilities.map(([key, value]) => (
                      <div className="cap-item" key={key}>
                        <span className={`cap-icon ${value ? "yes" : "no"}`}>
                          {value ? <CheckCircle size={15} weight="fill" aria-hidden="true" /> : <Minus size={15} aria-hidden="true" />}
                        </span>
                        <span className="mono">{key}</span>
                        <span className={value ? "cap-yes" : "muted"}>{value ? "支持" : "不支持"}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="detail-section">
                <h3>
                  <Clock size={15} aria-hidden="true" />
                  路径
                </h3>
                <div className="code-block">
                  <code className="truncate" title={detail.path ?? ""}>
                    {detail.path ?? "—"}
                  </code>
                </div>
              </div>

              <div className="detail-section">
                <h3>调用方式</h3>
                <p className="muted small">
                  API 是统一的，Agent 只是 <code>agent</code> 参数。把{" "}
                  <code>&lt;absolute-path&gt;</code> 换成你的工作区路径。
                </p>
                {detail.snippets && <InvocationSnippet snippets={detail.snippets} />}
              </div>

              {detail.invocation && (
                <div className="detail-section">
                  <h3>端点</h3>
                  <table className="endpoints">
                    <tbody>
                      {Object.entries(detail.invocation).map(([name, value]) => (
                        <tr key={name}>
                          <td className="mono">{name}</td>
                          <td>
                            <code>
                              {value.method} {value.path}
                            </code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
