import {
  DownloadSimple,
  ArrowClockwise,
  CaretDown,
  CaretUp,
  Check,
  CheckCircle,
  Clock,
  Copy,
  MagnifyingGlass,
  Minus,
  PushPin,
  Robot,
  TerminalWindow,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  getAgent,
  getAgents,
  getInstallJob,
  getSettings,
  patchSettings,
  setAgentPath,
  startInstall,
} from "../api/client";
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
import { AgentStatusBadge, SourceBadge } from "../components/AgentStatusBadge";
import { InvocationSnippet } from "../components/InvocationSnippet";
import { ToastHost, useToasts } from "../components/Toast";
import type { AgentInfo, InstallJob } from "../types";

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

const RESOLVE_LABELS: Record<string, string> = {
  override: "手动指定",
  managed: "网关托管",
  path: "PATH",
  extra: "额外目录",
  npx: "npx",
  bundled: "仓库依赖",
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
  const [copiedInstall, setCopiedInstall] = useState(false);
  // User-defined ordering (pin / move up / move down), persisted locally.
  const [order, setOrder] = useState<OrderMap>(() => loadOrder());
  const applyOrder = (next: OrderMap): void => {
    setOrder(next);
    saveOrder(next);
  };
  const [installing, setInstalling] = useState(false);
  const [installJob, setInstallJob] = useState<InstallJob | null>(null);
  // Agent search roots (global) and per-agent executable override.
  const [dirsOpen, setDirsOpen] = useState(false);
  const [dirsDraft, setDirsDraft] = useState("");
  const [savingDirs, setSavingDirs] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [savingPath, setSavingPath] = useState(false);
  const installPollRef = useRef<number | null>(null);
  const { toasts, notify, dismiss } = useToasts();
  const [checking, setChecking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [catalog, setCatalog] = useState<{
    upToDate: boolean;
    local: { version: string | null; agents: number; ageDays: number | null };
    upstream: { version: string | null };
  } | null>(null);

  const checkCatalog = async () => {
    setChecking(true);
    setError(null);
    try {
      setCatalog(await api("/v1/catalog/check"));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const syncCatalog = async () => {
    setSyncing(true);
    setError(null);
    try {
      const result = await api<{ agents: number; version: string }>("/v1/catalog/sync?apply=true", {
        method: "POST",
      });
      setCatalog({
        upToDate: true,
        local: { version: result.version, agents: result.agents, ageDays: 0 },
        upstream: { version: result.version },
      });
      await load();
      // Registry commit hash stays internal (snapshot `version` field) — the
      // toast only reports what the user cares about: how many agents synced.
      notify("success", `目录已同步：${result.agents} 个 agent`);
    } catch (err) {
      notify("error", `同步失败：${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  };

  // No network on mount. The button starts as「检查更新」; the first click runs
  // the upstream check, later clicks run the actual sync when one is available.
  const onCatalogAction = async () => {
    if (!catalog) {
      await checkCatalog();
      return;
    }
    await syncCatalog();
  };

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
    setCopiedInstall(false);
    setInstallJob(null);
    if (installPollRef.current !== null) {
      window.clearInterval(installPollRef.current);
      installPollRef.current = null;
    }
    try {
      const info = await getAgent(id);
      setDetail(info);
      setPathDraft(info.resolvedVia === "override" ? (info.path ?? "") : "");
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const toggleDirs = async () => {
    if (!dirsOpen) {
      try {
        const settings = await getSettings();
        setDirsDraft(settings.agentDirs.join("\n"));
      } catch (err) {
        notify("error", `读取设置失败：${(err as Error).message}`);
        return;
      }
    }
    setDirsOpen((value) => !value);
  };

  const saveDirs = async () => {
    if (savingDirs) return;
    setSavingDirs(true);
    try {
      const dirs = dirsDraft
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await patchSettings({ agentDirs: dirs });
      await load(true);
      notify("success", dirs.length > 0 ? `已保存 ${dirs.length} 个探测目录` : "已清空探测目录");
      setDirsOpen(false);
    } catch (err) {
      notify("error", `保存失败：${(err as Error).message}`);
    } finally {
      setSavingDirs(false);
    }
  };

  const savePath = async (value: string | null) => {
    if (!detail || savingPath) return;
    setSavingPath(true);
    try {
      const result = await setAgentPath(detail.id, value);
      if (result.agent) setDetail(result.agent);
      setPathDraft(result.agent?.resolvedVia === "override" ? (result.agent.path ?? "") : "");
      await load(true);
      notify("success", value ? "已指定可执行文件" : "已清除指定路径");
    } catch (err) {
      notify("error", `保存失败：${(err as Error).message}`);
    } finally {
      setSavingPath(false);
    }
  };

  const installSpec = detail?.install ?? null;
  const installCommand =
    installSpec?.kind === "npm"
      ? `npm install -g ${installSpec.package}${installSpec.version ? `@${installSpec.version}` : ""}`
      : installSpec?.kind === "command"
        ? installSpec.line
        : installSpec?.kind === "manual"
          ? installSpec.url
          : "";

  // Fire the install, then poll the job until it leaves "running".
  const install = async () => {
    if (!detail || installing) return;
    setInstalling(true);
    setError(null);
    try {
      const { job } = await startInstall(detail.id);
      setInstallJob(job);
      if (installPollRef.current !== null) window.clearInterval(installPollRef.current);
      installPollRef.current = window.setInterval(async () => {
        try {
          const poll = await getInstallJob(detail.id);
          setInstallJob(poll.job);
          if (poll.job.state !== "running" && installPollRef.current !== null) {
            window.clearInterval(installPollRef.current);
            installPollRef.current = null;
            if (poll.job.state === "ok") {
              // npm succeeded; the server then probed the agent over ACP.
              if (poll.job.probe?.ok) {
                notify("success", `${detail.name} 安装完成，ACP 握手通过，可直接使用`);
              } else {
                notify(
                  "error",
                  `${detail.name} 已安装，但 ACP 握手失败${poll.job.probe?.error ? `：${poll.job.probe.error}` : ""}`,
                );
              }
              await load(true);
              if (poll.job.probe?.ok) {
                // Refresh the open detail panel so the state badge flips to ready.
                try {
                  setDetail(await getAgent(detail.id));
                } catch {
                  /* detail refresh is cosmetic */
                }
              }
            } else {
              notify("error", `${detail.name} 安装失败：npm 退出码 ${poll.job.exitCode ?? "?"}`);
            }
          }
        } catch {
          /* poll errors are transient; next tick retries */
        }
      }, 2000);
    } catch (err) {
      notify("error", `安装失败：${(err as Error).message}`);
    } finally {
      setInstalling(false);
    }
  };

  useEffect(() => {
    return () => {
      if (installPollRef.current !== null) window.clearInterval(installPollRef.current);
    };
  }, []);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return agents
      .filter((agent) => {
        const matchesFilter = filter === "all" || agent.state === filter;
        const matchesQuery =
          !query ||
          agent.id.toLowerCase().includes(query) ||
          agent.name.toLowerCase().includes(query);
        return matchesFilter && matchesQuery;
      })
      .slice()
      .sort(byUserOrder(order, (a, b) => a.id.localeCompare(b.id)));
  }, [agents, filter, search, order]);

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
      <ToastHost toasts={toasts} onDismiss={dismiss} />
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
        <div className="header-actions">
          <button className="btn secondary" onClick={() => void toggleDirs()}>
            <TerminalWindow size={16} aria-hidden="true" />
            探测目录
          </button>
          <button className="btn secondary" onClick={() => void load(true)} disabled={loading}>
            <ArrowClockwise size={16} className={loading ? "spin" : ""} aria-hidden="true" />
            {loading ? "扫描中…" : "重新扫描"}
          </button>
          <button
            className="btn secondary"
            onClick={() => void onCatalogAction()}
            disabled={checking || syncing || (catalog?.upToDate ?? false)}
            title={
              catalog?.upToDate
                ? "快照已是最新"
                : catalog
                  ? `上游 ${catalog.upstream.version ?? "?"} · 本地 ${catalog.local.version ?? "?"}（${catalog.local.agents} 个 agent）`
                  : undefined
            }
          >
            <DownloadSimple size={16} className={syncing ? "spin" : ""} aria-hidden="true" />
            {checking
              ? "检查中…"
              : syncing
                ? "同步中…"
                : catalog
                  ? catalog.upToDate
                    ? "已是最新"
                    : "同步官方目录"
                  : "检查更新"}
          </button>
        </div>
      </header>

      {dirsOpen && (
        <section className="panel agent-dirs-panel" aria-label="额外探测目录">
          <div>
            <strong>额外探测目录</strong>
            <p className="muted small">
              每行一个绝对路径，追加在 PATH 与平台默认目录之后——只补充、不会遮蔽系统命令。
              命中后仍需一次 ACP 握手才会标为可用。npx 类 Agent 不受影响。
            </p>
          </div>
          <textarea
            value={dirsDraft}
            onChange={(event) => setDirsDraft(event.target.value)}
            placeholder={"D:\\tools\nE:\\bin"}
            spellCheck={false}
            aria-label="额外探测目录，每行一个"
          />
          <div className="agent-dirs-actions">
            <button className="btn primary sm" onClick={() => void saveDirs()} disabled={savingDirs}>
              {savingDirs ? "保存中…" : "保存并重新扫描"}
            </button>
            <button className="btn secondary sm" onClick={() => setDirsOpen(false)} disabled={savingDirs}>
              取消
            </button>
          </div>
        </section>
      )}

      {catalog && !catalog.upToDate && (
        <div className="alert warning" role="status">
          <span>
            官方目录有更新：本地 {catalog.local.version ?? "无"}（{catalog.local.agents} 个 agent，
            {catalog.local.ageDays ?? "?"} 天前同步）→ 上游 {catalog.upstream.version ?? "?"}。
            点击「同步官方目录」拉取；也可以在命令行运行 <code className="mono">npm run catalog:sync</code>。
          </span>
        </div>
      )}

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

            {filtered.map((agent) => {
              const pinned = isOrdered(order, agent.id);
              const edge = orderEdges(order, agent.id);
              return (
                <div key={agent.id} className={`agent-row-wrap ${pinned ? "pinned" : ""}`}>
                  <button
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
                  <span className="ctx-order" role="group" aria-label={`调整 ${agent.id} 的排序`}>
                    <button
                      className="ctx-order-btn"
                      onClick={() => applyOrder(pinned ? unpin(order, agent.id) : pin(order, agent.id))}
                      title={pinned ? "取消置顶" : "置顶"}
                      aria-label={pinned ? `取消置顶 ${agent.id}` : `置顶 ${agent.id}`}
                    >
                      <PushPin size={11} weight={pinned ? "fill" : "regular"} aria-hidden="true" />
                    </button>
                    {pinned && (
                      <>
                        <button
                          className="ctx-order-btn"
                          onClick={() => applyOrder(moveUp(order, agent.id))}
                          disabled={edge.top}
                          title="上移"
                          aria-label={`上移 ${agent.id}`}
                        >
                          <CaretUp size={11} aria-hidden="true" />
                        </button>
                        <button
                          className="ctx-order-btn"
                          onClick={() => applyOrder(moveDown(order, agent.id))}
                          disabled={edge.bottom}
                          title="下移"
                          aria-label={`下移 ${agent.id}`}
                        >
                          <CaretDown size={11} aria-hidden="true" />
                        </button>
                      </>
                    )}
                  </span>
                </div>
              );
            })}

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

              {installSpec && (
                <div className="detail-section">
                  <h3>
                    <DownloadSimple size={15} aria-hidden="true" />
                    安装
                  </h3>
                  <div className="code-block">
                    <code>{installCommand}</code>
                    <button
                      className="icon-btn"
                      aria-label="复制安装命令"
                      onClick={() => void copyLaunch(installCommand)}
                    >
                      {copiedInstall ? (
                        <Check size={15} aria-hidden="true" />
                      ) : (
                        <Copy size={15} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  {/* Only a confirmed probe (ready) suppresses the button —
                      "unknown" just means npx exists, the package may be missing. */}
                  {detail.state === "ready" ? (
                    <p className="muted small">本机已检测到该 Agent，重装通常没有必要。</p>
                  ) : installSpec.kind === "npm" ? (
                    <>
                      <button
                        className="btn primary sm install-btn"
                        onClick={() => void install()}
                        disabled={installing || installJob?.state === "running"}
                      >
                        <DownloadSimple size={14} className={installing ? "spin" : ""} aria-hidden="true" />
                        {installJob?.state === "running"
                          ? "安装中…（npm install 可能耗时几分钟）"
                          : installing
                            ? "提交中…"
                            : detail.state === "unknown"
                              ? `重新安装（npm install -g ${installSpec.package}）`
                              : `一键安装（npm install -g ${installSpec.package}）`}
                      </button>
                      {installJob && installJob.state !== "running" && (
                        <p className={`muted small ${installJob.state === "failed" ? "install-error" : ""}`}>
                          {installJob.state === "ok"
                            ? installJob.probe?.ok
                              ? "安装完成，ACP 握手通过——网关已确认这个 Agent 可启动、可建会话。"
                              : `安装完成，但 ACP 握手未通过${installJob.probe?.error ? `：${installJob.probe.error}` : "（可能是 CLI 需要登录或首次初始化）"}。`
                            : `npm 退出码 ${installJob.exitCode ?? "?"}。`}
                        </p>
                      )}
                      {installJob?.output && installJob.state === "failed" && (
                        <pre className="install-output">{installJob.output}</pre>
                      )}
                    </>
                  ) : (
                    <p className="muted small">
                      该 Agent 不支持自动安装，请使用上面的命令手动安装后重新扫描。
                    </p>
                  )}
                </div>
              )}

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
                <div className="path-source">
                  {detail.resolvedVia && (
                    <span className="tag">
                      来源：{RESOLVE_LABELS[detail.resolvedVia] ?? detail.resolvedVia}
                    </span>
                  )}
                  {detail.resolvedDir && (
                    <span className="muted small mono truncate" title={detail.resolvedDir}>
                      {detail.resolvedDir}
                    </span>
                  )}
                </div>
                {detail.integrated && (
                  <>
                    <div className="path-override">
                      <input
                        value={pathDraft}
                        onChange={(event) => setPathDraft(event.target.value)}
                        placeholder="指定可执行文件的绝对路径"
                        spellCheck={false}
                        aria-label={`为 ${detail.id} 指定可执行文件`}
                      />
                      <button
                        className="btn secondary sm"
                        onClick={() => void savePath(pathDraft.trim() || null)}
                        disabled={savingPath}
                      >
                        {savingPath ? "保存中…" : "保存"}
                      </button>
                      {detail.resolvedVia === "override" && (
                        <button
                          className="btn secondary sm"
                          onClick={() => void savePath(null)}
                          disabled={savingPath}
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <p className="muted small">
                      指定后优先级最高，发现与启动同时生效；留空保存等于清除。
                    </p>
                  </>
                )}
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
