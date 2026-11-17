import type { AgentInfo, GatewayEvent, SessionConfigOption, SessionMeta } from "../types";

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

export function getDoctor(): Promise<{ cwd: string; webBuilt: boolean; agents: Record<string, number> }> {
  return api("/v1/doctor");
}

export function getSessions(): Promise<SessionMeta[]> {
  return api<{ sessions: SessionMeta[] }>("/v1/sessions").then((r) => r.sessions);
}

export function deleteSession(id: string): Promise<void> {
  return api<void>(`/v1/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function interruptSession(id: string): Promise<void> {
  return api<void>(`/v1/sessions/${encodeURIComponent(id)}/interrupt`, { method: "POST" });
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

export function getTranscript(id: string): Promise<GatewayEvent[]> {
  return api<{ events: GatewayEvent[] }>(
    `/v1/sessions/${encodeURIComponent(id)}/transcript?limit=500`,
  ).then((r) => r.events);
}

export function getConfig(id: string): Promise<SessionConfigOption[]> {
  return api<{ configOptions: SessionConfigOption[] }>(
    `/v1/sessions/${encodeURIComponent(id)}/config`,
  ).then((r) => r.configOptions);
}

export function setConfig(
  id: string,
  configId: string,
  value: string,
): Promise<SessionConfigOption[]> {
  return api<{ configOptions: SessionConfigOption[] }>(
    `/v1/sessions/${encodeURIComponent(id)}/config`,
    { method: "POST", body: JSON.stringify({ configId, value }) },
  ).then((r) => r.configOptions);
}
