import type { AgentInfo, GatewayEvent, InstallJob, ModelInfo, SessionMeta } from "../types";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

const CSRF_HEADER = { "x-requested-with": "agent-gateway" };

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...CSRF_HEADER, ...(init.headers as Record<string, string>) };
  if (init.body) headers["content-type"] = "application/json";

  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    throw new ApiError(
      body.error?.code ?? `HTTP_${response.status}`,
      body.error?.message ?? response.statusText,
      response.status,
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function getAgents(refresh = false): Promise<AgentInfo[]> {
  return api<{ agents: AgentInfo[] }>(`/v1/agents${refresh ? "?refresh=true" : ""}`).then((r) => r.agents);
}

export function getAgent(id: string): Promise<AgentInfo> {
  return api<AgentInfo>(`/v1/agents/${encodeURIComponent(id)}`);
}

export function startInstall(id: string): Promise<{ job: InstallJob }> {
  return api<{ job: InstallJob }>(`/v1/agents/${encodeURIComponent(id)}/install`, {
    method: "POST",
  });
}

export function getInstallJob(id: string): Promise<{ job: InstallJob }> {
  return api<{ job: InstallJob }>(`/v1/agents/${encodeURIComponent(id)}/install`);
}

export function getSessions(): Promise<SessionMeta[]> {
  return api<{ sessions: SessionMeta[] }>("/v1/sessions").then((r) => r.sessions);
}

/** Models observed from live ACP sessions (GET /v1/models). */
export function getModels(): Promise<ModelInfo[]> {
  return api<{ data: ModelInfo[] }>("/v1/models").then((r) => r.data);
}

export interface ModelRefreshResult {
  agentId: string;
  models: string[];
  /** `live` reuses an active session; `probe` started a throwaway ACP session. */
  source: "live" | "probe";
}

/** Explicitly re-read one agent's model list (cache-first, then ACP probe). */
export function refreshAgentModels(id: string): Promise<ModelRefreshResult> {
  return api<ModelRefreshResult>(`/v1/agents/${encodeURIComponent(id)}/models/refresh`, {
    method: "POST",
  });
}

export type ApprovalMode = "ask" | "allow_once" | "deny";

export interface GatewaySettings {
  defaultApproval: ApprovalMode;
  /** Extra directories searched after PATH and the platform defaults. */
  agentDirs: string[];
  /** agentId → absolute executable path (highest priority). */
  agentPathOverrides: Record<string, string>;
}

/** Pin an agent to a specific executable; `null` clears the override. */
export function setAgentPath(
  id: string,
  path: string | null,
): Promise<{ agent: AgentInfo | null; settings: GatewaySettings }> {
  return api<{ agent: AgentInfo | null; settings: GatewaySettings }>(
    `/v1/agents/${encodeURIComponent(id)}/path`,
    { method: "PUT", body: JSON.stringify({ path }) },
  );
}

export function getSettings(): Promise<GatewaySettings> {
  return api<{ settings: GatewaySettings }>("/v1/settings").then((r) => r.settings);
}

export function patchSettings(patch: Partial<GatewaySettings>): Promise<GatewaySettings> {
  return api<{ settings: GatewaySettings }>("/v1/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  }).then((r) => r.settings);
}

export function deleteSession(id: string): Promise<void> {
  return api<void>(`/v1/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function interruptSession(id: string): Promise<void> {
  return api<void>(`/v1/sessions/${encodeURIComponent(id)}/interrupt`, { method: "POST" });
}

/** Stops the session's agent process; the archive record is kept. */
export function closeLiveSession(id: string): Promise<void> {
  return api<void>(`/v1/sessions/${encodeURIComponent(id)}/close`, { method: "POST" });
}

export function resolveApproval(
  sessionId: string,
  approvalId: string,
  decision: string,
): Promise<void> {
  return api<void>(
    `/v1/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
    { method: "POST", body: JSON.stringify({ decision }) },
  );
}

export function getTranscript(
  id: string,
  opts: { limit?: number; tail?: boolean } = {},
): Promise<GatewayEvent[]> {
  // tail=true reads from the end of the JSONL. For long sessions a plain
  // limit=500 returns the OLDEST events — the "load last session" view would
  // render the session's first turn instead of the latest one.
  const limit = opts.limit ?? 500;
  const tail = opts.tail ? "&tail=true" : "";
  return api<{ events: GatewayEvent[] }>(
    `/v1/sessions/${encodeURIComponent(id)}/transcript?limit=${limit}${tail}`,
  ).then((r) => r.events);
}

/**
 * The last turn's events only. Uses the server-side `lastTurn=true` mode so
 * turn boundaries are located in the store (robust even when the final turn
 * holds more events than any fixed window).
 */
export function getLastTurn(id: string): Promise<{ events: GatewayEvent[]; turnCount: number }> {
  return api<{ events: GatewayEvent[]; turnCount: number }>(
    `/v1/sessions/${encodeURIComponent(id)}/transcript?lastTurn=true`,
  ).then((r) => ({ events: r.events, turnCount: r.turnCount }));
}

