import {
  CheckCircle,
  CircleNotch,
  MinusCircle,
  Question,
  WarningCircle,
  XCircle,
} from "@phosphor-icons/react";

const AGENT_LABELS: Record<string, string> = {
  ready: "可用",
  not_installed: "未安装",
  unsupported: "未适配",
  unknown: "未验证",
};

const AGENT_ICONS: Record<string, typeof CheckCircle> = {
  ready: CheckCircle,
  not_installed: MinusCircle,
  unsupported: WarningCircle,
  unknown: Question,
};

export function AgentStatusBadge({ state }: { state: string }) {
  const Icon = AGENT_ICONS[state] ?? Question;
  return (
    <span className={`pill state-${state}`}>
      <Icon size={13} weight="fill" aria-hidden="true" />
      {AGENT_LABELS[state] ?? state}
    </span>
  );
}

export function SourceBadge({ source }: { source: string | null | undefined }) {
  if (!source) return null;
  return <span className={`tag source-${source}`}>{source}</span>;
}

const SESSION_LABELS: Record<string, string> = {
  ready: "就绪",
  busy: "运行中",
  waiting_approval: "等待审批",
  starting: "启动中",
  dead: "已退出",
  closed: "已关闭",
};

const SESSION_ICONS: Record<string, typeof CheckCircle> = {
  ready: CheckCircle,
  busy: CircleNotch,
  waiting_approval: WarningCircle,
  starting: CircleNotch,
  dead: XCircle,
  closed: MinusCircle,
};

export function SessionStateBadge({ state }: { state: string }) {
  const Icon = SESSION_ICONS[state] ?? Question;
  return (
    <span className={`pill session-${state}`}>
      <Icon size={13} weight="fill" className={state === "busy" || state === "starting" ? "spin" : ""} aria-hidden="true" />
      {SESSION_LABELS[state] ?? state}
    </span>
  );
}
