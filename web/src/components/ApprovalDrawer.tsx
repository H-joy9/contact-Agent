import { Check, Clock, ShieldWarning, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ApprovalRecord } from "../types";

export function ApprovalDrawer({
  approval,
  onDecide,
  onCancel,
}: {
  approval: ApprovalRecord;
  onDecide: (optionId: string) => void;
  onCancel: () => void;
}) {
  const [now, setNow] = useState(Date.now());
  const firstButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approval.id]);

  useEffect(() => {
    firstButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const created = new Date(approval.createdAt).getTime();
  const expires = new Date(approval.expiresAt).getTime();
  const total = Number.isFinite(created) && Number.isFinite(expires) ? expires - created : 0;
  const remainingMs = Number.isFinite(expires) ? Math.max(0, expires - now) : 0;
  const remaining = Math.ceil(remainingMs / 1000);
  const progress = total > 0 ? Math.min(100, (remainingMs / total) * 100) : 0;
  const urgent = remainingMs < 60_000;

  const tool = (approval.toolCall ?? {}) as Record<string, unknown>;
  const title = String(tool.title ?? tool.toolCallId ?? "工具调用");

  return (
    <div className="approval-backdrop" onMouseDown={onCancel}>
      <aside
        className="approval-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="approval-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="approval-header">
          <span className="approval-icon">
            <ShieldWarning size={20} weight="fill" aria-hidden="true" />
          </span>
          <div className="approval-heading">
            <h2 id="approval-title">需要你确认</h2>
            <p>Agent 请求在你授权后执行一个操作</p>
          </div>
          <button className="icon-btn" onClick={onCancel} aria-label="关闭审批">
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="approval-tool">
          <div className="approval-tool-title mono">{title}</div>
          <div className="approval-tool-meta">
            <span className="tag">{String(tool.kind ?? "tool")}</span>
            <span className="mono muted">{String(tool.toolCallId ?? "")}</span>
          </div>
        </div>

        <details className="approval-raw">
          <summary>查看原始请求</summary>
          <pre>{JSON.stringify(approval.toolCall, null, 2)}</pre>
        </details>

        <div className={`approval-timer ${urgent ? "urgent" : ""}`}>
          <div className="approval-timer-row">
            <Clock size={14} aria-hidden="true" />
            <span className="mono">
              剩余 {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}
            </span>
          </div>
          <div className="approval-progress" aria-hidden="true">
            <div style={{ width: `${progress}%` }} />
          </div>
        </div>

        <div className="approval-actions">
          {approval.options.map((option, index) => {
            const allow = option.kind.startsWith("allow");
            const variant =
              option.kind === "allow_once" ? "primary" : allow ? "secondary" : "danger";
            return (
              <button
                key={option.optionId}
                ref={index === 0 ? firstButton : undefined}
                className={`btn ${variant}`}
                onClick={() => onDecide(option.optionId)}
              >
                {allow ? <Check size={16} weight="bold" aria-hidden="true" /> : <X size={16} weight="bold" aria-hidden="true" />}
                {option.name}
              </button>
            );
          })}
          <button className="btn ghost" onClick={onCancel}>
            取消
          </button>
        </div>
      </aside>
    </div>
  );
}
