import type { GatewayEvent } from "../types";

async function readSse(response: Response, onEvent: (event: GatewayEvent) => void): Promise<void> {
  if (!response.body) throw new Error("streaming is not supported by this browser");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (data) {
        try {
          onEvent(JSON.parse(data) as GatewayEvent);
        } catch {
          /* ignore malformed frame */
        }
      }
      index = buffer.indexOf("\n\n");
    }
  }
}

export interface StreamResult {
  /** Parsed `chat.completion.chunk` frames, `[DONE]` excluded. */
  chunks: Record<string, unknown>[];
}

export interface SendMessageOptions {
  sessionId: string;
  input: string;
  /** Required only when the sessionId is unknown to the gateway (creation). */
  agent?: string;
  workspace?: string;
  /** ACP model id; omitted leaves the agent's own default in place. */
  model?: string;
  /**
   * Resume the control-plane event feed after this sequence number.
   * Defaults to the session's latest persisted seq (probed before the POST):
   * the UI only wants events produced by *this* turn, never a replay of the
   * session's history (whose trailing `turn_finished` would abort the
   * subscription before the turn even starts).
   */
  afterSeq?: number;
  /**
   * Skip the tail probe. The caller knows the session is brand-new (no
   * transcript to read), avoiding a guaranteed-404 network log.
   */
  fresh?: boolean;
  onEvent: (event: GatewayEvent) => void;
  signal?: AbortSignal;
}

/**
 * Sends one turn through the OpenAI-compatible endpoint.
 *
 * Two streams run in parallel:
 *  - the OpenAI response body (captured here as `chunks`, which is what the
 *    caller of the API actually receives);
 *  - the control-plane event feed, used to render thoughts, tool calls and
 *    approvals in the UI.
 */
export async function streamMessage(opts: SendMessageOptions): Promise<StreamResult> {
  // Probe the session's event tail BEFORE the POST. The gateway starts
  // emitting events the moment the POST lands; probing afterwards races the
  // agent and can skip this turn's own events (worst case: the
  // permission_request is counted as "history", the auto-approval never fires
  // and the turn hangs). Probing first gives a watermark that is always
  // strictly below anything this turn produces.
  let startSeq = opts.afterSeq ?? 0;
  if (!opts.afterSeq && !opts.fresh) {
    try {
      // tail=true + limit=1: the LAST persisted event (a plain limit=1 would
      // return the first line of the JSONL, seq 1).
      const probe = await fetch(
        `/v1/sessions/${encodeURIComponent(opts.sessionId)}/transcript?limit=1&tail=true&afterSeq=0`,
        { headers: { "x-requested-with": "agent-gateway" }, signal: opts.signal },
      );
      if (probe.ok) {
        const body = (await probe.json()) as { nextSeq?: number };
        startSeq = body.nextSeq ?? 0;
      }
    } catch {
      /* fall back to 0: subscribe from the session start */
    }
  }

  const response = await fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "agent-gateway" },
    body: JSON.stringify({
      sessionId: opts.sessionId,
      messages: [{ role: "user", content: opts.input }],
      stream: true,
      agentApproval: "ask",
      ...(opts.agent ? { agentId: opts.agent } : {}),
      ...(opts.workspace ? { agentWorkspace: opts.workspace } : {}),
      ...(opts.model ? { model: opts.model } : {}),
    }),
    signal: opts.signal,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: { message?: string; code?: string };
    };
    throw new Error(body.error?.message ?? `request failed: ${response.status}`);
  }

  const sessionId = response.headers.get("x-agent-session-id") ?? opts.sessionId;
  const path = response.headers.get("x-agent-session-path") ?? "created";
  const contextMode = response.headers.get("x-agent-context-mode") ?? "full";

  // Keep the existing UI contract: the first event announces how the session
  // was resolved. The header carries the same information.
  opts.onEvent({
    seq: startSeq,
    ts: new Date().toISOString(),
    type: "session_path",
    data: { path, sessionId, contextMode },
  });

  const chunks: Record<string, unknown>[] = [];
  const collectFrames = async (): Promise<void> => {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (data && data !== "[DONE]") {
          try {
            chunks.push(JSON.parse(data) as Record<string, unknown>);
          } catch {
            /* ignore malformed frame */
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
  };

  const frameLoop = collectFrames().catch(() => {
    /* frame capture is best effort; the event feed is authoritative for the UI */
  });

  const controller = new AbortController();
  const abort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", abort);

  try {
    await subscribeEvents(
      sessionId,
      startSeq,
      (event) => {
        opts.onEvent(event);
        if (event.type === "turn_finished") controller.abort();
      },
      controller.signal,
    );
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
  }

  await frameLoop;
  return { chunks };
}

export async function subscribeEvents(
  sessionId: string,
  afterSeq: number,
  onEvent: (event: GatewayEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${afterSeq}`,
    { headers: { "x-requested-with": "agent-gateway" }, signal },
  );
  if (!response.ok) throw new Error(`event stream failed: ${response.status}`);
  await readSse(response, onEvent);
}
