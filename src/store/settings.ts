import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ApprovalMode = "ask" | "allow_once" | "deny";

export interface GatewaySettings {
  /**
   * Gateway-wide approval policy for callers that cannot answer permission
   * requests mid-turn (OpenAI-compatible clients, unattended A2A callers).
   * Per-request `agentApproval` still overrides this.
   */
  defaultApproval: ApprovalMode;
  /**
   * Extra directories appended to the agent search path. Searched after PATH
   * and the platform defaults, so they add tools without shadowing system ones.
   */
  agentDirs: string[];
  /** agentId → absolute executable path. Highest-priority resolution. */
  agentPathOverrides: Record<string, string>;
}

/** Keep only absolute, existing directories; silently drop anything else. */
function normalizeDirs(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const dir = item.trim();
    if (!dir || !path.isAbsolute(dir)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

function normalizeOverrides(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!id || typeof raw !== "string") continue;
    const command = raw.trim();
    if (!command || !path.isAbsolute(command)) continue;
    out[id] = command;
  }
  return out;
}

/**
 * Runtime-mutable gateway settings, persisted next to the rest of the gateway
 * state. Env values seed the initial content; anything saved from the UI wins
 * across restarts.
 */
export class SettingsStore {
  private readonly file: string;
  private value: GatewaySettings;

  constructor(dataDir: string, defaults: GatewaySettings) {
    this.file = path.join(dataDir, "settings.json");
    this.value = {
      ...defaults,
      agentDirs: [...defaults.agentDirs],
      agentPathOverrides: { ...defaults.agentPathOverrides },
    };
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<GatewaySettings>;
      if (parsed.defaultApproval) this.value.defaultApproval = parsed.defaultApproval;
      const dirs = normalizeDirs(parsed.agentDirs);
      if (dirs) this.value.agentDirs = dirs;
      const overrides = normalizeOverrides(parsed.agentPathOverrides);
      if (overrides) this.value.agentPathOverrides = overrides;
    } catch {
      /* a corrupt settings file must not prevent startup */
    }
  }

  private flush(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(this.value, null, 2), "utf8");
      renameSync(tmp, this.file);
    } catch {
      /* best effort: the in-memory value still applies */
    }
  }

  get(): GatewaySettings {
    return {
      ...this.value,
      agentDirs: [...this.value.agentDirs],
      agentPathOverrides: { ...this.value.agentPathOverrides },
    };
  }

  update(patch: Partial<GatewaySettings>): GatewaySettings {
    if (patch.defaultApproval) this.value.defaultApproval = patch.defaultApproval;
    const dirs = normalizeDirs(patch.agentDirs);
    if (dirs) this.value.agentDirs = dirs;
    const overrides = normalizeOverrides(patch.agentPathOverrides);
    if (overrides) this.value.agentPathOverrides = overrides;
    this.flush();
    return this.get();
  }
}