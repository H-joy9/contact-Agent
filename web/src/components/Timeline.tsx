import {
  Brain,
  CaretRight,
  CheckCircle,
  CircleNotch,
  FileCode,
  FileText,
  Globe,
  ListChecks,
  MagnifyingGlass,
  PencilSimple,
  Robot,
  ShieldCheck,
  TerminalWindow,
  Trash,
  WarningOctagon,
  Wrench,
} from "@phosphor-icons/react";
import { useEffect, useRef, type ReactNode } from "react";
import type { TimelineItem } from "../lib/timeline";

function textOf(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("");
  if (typeof content === "object") {
    const item = content as Record<string, unknown>;
    if (item.type === "text") return String(item.text ?? "");
    if (item.type === "content") return textOf(item.content);
  }
  return "";
}

const TOOL_ICONS: Record<string, typeof Wrench> = {
  edit: PencilSimple,
  execute: TerminalWindow,
  read: FileText,
  search: MagnifyingGlass,
  fetch: Globe,
  delete: Trash,
};

function ToolContent({ content }: { content: unknown }) {
  if (!Array.isArray(content) || content.length === 0) return null;
  return (
    <div className="tool-content">
      {content.map((block, index) => {
        const item = (block ?? {}) as Record<string, unknown>;
        if (item.type === "diff") {
          const oldText = String(item.oldText ?? "");
          const newText = String(item.newText ?? "");
          return (
            <div className="diff" key={index}>
              <div className="diff-head">
                <FileCode size={14} aria-hidden="true" />
                <span className="mono">{String(item.path ?? "diff")}</span>
                <span className="diff-badge">DIFF</span>
              </div>
              <pre className="diff-body">
                {oldText
                  ? oldText.split("\n").map((line, lineIndex) => (
                      <span className="diff-line old" key={`o${lineIndex}`}>
                        {`- ${line}`}
                        {"\n"}
                      </span>
                    ))
                  : null}
                {newText
                  ? newText.split("\n").map((line, lineIndex) => (
                      <span className="diff-line new" key={`n${lineIndex}`}>
                        {`+ ${line}`}
                        {"\n"}
                      </span>
                    ))
                  : null}
              </pre>
            </div>
          );
        }
        if (item.type === "content") {
          return (
            <pre className="tool-text" key={index}>
              {textOf(item.content)}
            </pre>
          );
        }
        return (
          <pre className="tool-text" key={index}>
            {textOf(item)}
          </pre>
        );
      })}
    </div>
  );
}

function previewOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    const item = (block ?? {}) as Record<string, unknown>;
    if (item.type === "diff" && item.path) return String(item.path);
    const text =
      item.type === "content" ? textOf(item.content).trim() : textOf(block).trim();
    if (text) return text.split("\n")[0]!.slice(0, 60);
  }
  return "";
}

function ToolCard({ item }: { item: Extract<TimelineItem, { kind: "tool" }> }) {
  const Icon = TOOL_ICONS[item.toolKind] ?? Wrench;
  const ref = useRef<HTMLDetailsElement>(null);
  const initialized = useRef(false);

  useEffect(() => {
    if (!ref.current) return;
    if (!initialized.current) {
      // Inside the process group, individual steps start folded.
      ref.current.open = false;
      initialized.current = true;
    }
    if (item.status === "failed") ref.current.open = true;
  }, [item.status]);

  const preview = previewOf(item.content);

  return (
    <details className={`tool-card status-${item.status}`} ref={ref}>
      <summary className="tool-head" aria-label={`${item.title}，展开或收起执行结果`}>
        <span className="tool-icon">
          <Icon size={15} aria-hidden="true" />
        </span>
        <span className="tool-kind mono">{item.toolKind}</span>
        <span className="tool-title">{item.title}</span>
        {preview && <span className="tool-preview">{preview}</span>}
        <span className={`tool-status ${item.status}`}>{item.status}</span>
        <CaretRight size={13} className="collapse-chevron" aria-hidden="true" />
      </summary>
      <ToolContent content={item.content} />
    </details>
  );
}

function ThinkingBlock({ text }: { text: string }) {
  return (
    <details className="thinking">
      <summary>
        <Brain size={14} aria-hidden="true" />
        思考过程
        <CaretRight size={13} className="collapse-chevron" aria-hidden="true" />
      </summary>
      <pre>{text}</pre>
    </details>
  );
}

function PlanCard({ entries }: { entries: unknown[] }) {
  return (
    <div className="plan-card">
      <div className="plan-title">
        <ListChecks size={15} aria-hidden="true" />
        执行计划
      </div>
      <ol>
        {entries.map((entry, index) => {
          const value = (entry ?? {}) as Record<string, unknown>;
          return <li key={index}>{String(value.content ?? value.status ?? "")}</li>;
        })}
      </ol>
    </div>
  );
}

function ApprovalNote({ resolved }: { resolved?: string }) {
  return (
    <div className={`approval-note ${resolved ? "resolved" : ""}`}>
      <ShieldCheck size={14} aria-hidden="true" />
      {resolved ? `审批已处理 · ${resolved}` : "审批请求 · 等待处理"}
    </div>
  );
}

function ItemView({ item }: { item: TimelineItem }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg-row user">
          <div className="msg-avatar user-avatar">你</div>
          <div className="bubble user-bubble">{item.text}</div>
        </div>
      );
    case "assistant":
      return (
        <div className="msg-row assistant">
          <div className="msg-avatar agent-avatar">
            <Robot size={16} aria-hidden="true" />
          </div>
          <div className="bubble assistant-bubble">
            <div className="msg-label">AGENT</div>
            {item.text}
          </div>
        </div>
      );
    case "thinking":
      return <ThinkingBlock text={item.text} />;
    case "tool":
      return <ToolCard item={item} />;
    case "plan":
      return <PlanCard entries={item.entries} />;
    case "approval":
      return <ApprovalNote resolved={item.resolved} />;
    case "config":
      return (
        <div className="config-note">
          <Wrench size={14} aria-hidden="true" />
          <span>
            配置变更 · <strong className="mono">{item.configId}</strong> →{" "}
            <span className="mono">{item.value}</span>
          </span>
        </div>
      );
    case "turn_end":
      return (
        <div className="turn-end">
          <CheckCircle size={14} weight="fill" aria-hidden="true" />
          <span>
            {item.stopReason} · {(item.durationMs / 1000).toFixed(1)}s
          </span>
        </div>
      );
    case "error":
      return (
        <div className="error-note">
          <WarningOctagon size={15} aria-hidden="true" />
          <span>
            <strong className="mono">{item.code}</strong> {item.message}
          </span>
        </div>
      );
    default:
      return null;
  }
}

function isProcessItem(item: TimelineItem): boolean {
  return (
    item.kind === "thinking" ||
    item.kind === "tool" ||
    item.kind === "plan" ||
    item.kind === "approval"
  );
}

function ProcessGroup({ items }: { items: TimelineItem[] }) {
  const toolCount = items.filter((item) => item.kind === "tool").length;
  const failed = items.some((item) => item.kind === "tool" && item.status === "failed");
  const running = items.some(
    (item) =>
      item.kind === "tool" &&
      ["pending", "in_progress", "running"].includes(item.status),
  );

  return (
    <details className={`process-group ${failed ? "has-failure" : ""}`}>
      <summary className="process-summary">
        <span className="process-icon">
          <ListChecks size={15} aria-hidden="true" />
        </span>
        <span className="process-title">执行过程</span>
        <span className="process-meta">
          {items.length} 步{toolCount > 0 ? ` · ${toolCount} 个工具` : ""}
        </span>
        {running && (
          <span className="process-live">
            <CircleNotch size={12} className="spin" aria-hidden="true" />
            运行中
          </span>
        )}
        {failed && <span className="process-failed">有失败</span>}
        <CaretRight size={13} className="collapse-chevron" aria-hidden="true" />
      </summary>
      <div className="process-items">
        {items.map((item, index) => (
          <ItemView item={item} key={index} />
        ))}
      </div>
    </details>
  );
}

export function Timeline({ items }: { items: TimelineItem[] }) {
  const nodes: ReactNode[] = [];
  let buffer: TimelineItem[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    nodes.push(<ProcessGroup items={buffer} key={`process-${nodes.length}`} />);
    buffer = [];
  };

  items.forEach((item, index) => {
    if (isProcessItem(item)) {
      buffer.push(item);
      return;
    }
    flush();
    nodes.push(<ItemView item={item} key={`item-${index}`} />);
  });
  flush();

  return <div className="timeline">{nodes}</div>;
}
