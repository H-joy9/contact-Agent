import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ApprovalMode = "ask" | "allow_once" | "deny";

export interface GatewaySettings {
  /**
   * Gateway-wide approval policy for callers that cannot answer permission
   * requests mid-turn (OpenAI-compatible clients, unattended A2A callers).
   * Per-request `agentApproval` still overrides this.
   */
  defaultApproval: ApprovalMode;
}

/**
 * Runtime-mutable gateway settings, persisted next to the rest of the gateway
 * state. The env-configured `defaultApproval` seeds the initial value; a value
 * saved from the UI wins across restarts.
 */
export class SettingsStore {
  private readonly file: string;
  private value: GatewaySettings;

  constructor(dataDir: string, defaults: GatewaySettings) {
    this.file = path.join(dataDir, "settings.json");
    this.value = { ...defaults };
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<GatewaySettings>;
      if (parsed.defaultApproval) this.value.defaultApproval = parsed.defaultApproval;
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
    return { ...this.value };
  }

  update(patch: Partial<GatewaySettings>): GatewaySettings {
    if (patch.defaultApproval) this.value.defaultApproval = patch.defaultApproval;
    this.flush();
    return this.get();
  }
}