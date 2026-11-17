import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface ModelEntry {
  id: string;
  ownedBy: string;
}

interface Persisted {
  [agentId: string]: string[];
}

function asOptions(value: unknown): { value: string; name?: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (item && typeof item === "object" && "value" in item) {
        const record = item as { value?: unknown; name?: unknown };
        return { value: String(record.value ?? ""), name: String(record.name ?? "") };
      }
      return { value: String(item), name: "" };
    })
    .filter((item) => item.value.length > 0);
}

/** Returns the model ids declared by an ACP `configOptions` payload. */
export function modelIdsOf(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  const ids: string[] = [];
  for (const option of configOptions) {
    if (!option || typeof option !== "object") continue;
    const record = option as { id?: unknown; category?: unknown; options?: unknown };
    const isModel = record.category === "model" || record.id === "model";
    if (!isModel) continue;
    for (const item of asOptions(record.options)) ids.push(item.value);
  }
  return [...new Set(ids)];
}

/**
 * Remembers which models each agent exposes.
 *
 * ACP only reports `configOptions` once a session exists, so the registry is
 * populated lazily from live sessions and persisted for later `/v1/models`
 * calls.
 */
export class ModelRegistry {
  private readonly file: string;
  private readonly byAgent = new Map<string, Set<string>>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "models.json");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Persisted;
      for (const [agentId, ids] of Object.entries(parsed)) {
        if (Array.isArray(ids)) this.byAgent.set(agentId, new Set(ids.map(String)));
      }
    } catch {
      /* a corrupt cache must not prevent startup */
    }
  }

  private flush(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const data: Persisted = {};
      for (const [agentId, ids] of this.byAgent) data[agentId] = [...ids];
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
      renameSync(tmp, this.file);
    } catch {
      /* best effort; the registry is a cache */
    }
  }

  record(agentId: string, configOptions: unknown): void {
    const ids = modelIdsOf(configOptions);
    if (ids.length === 0) return;
    const existing = this.byAgent.get(agentId);
    const next = new Set(ids);
    if (existing && existing.size === next.size && [...next].every((id) => existing.has(id))) return;
    this.byAgent.set(agentId, next);
    this.flush();
  }

  modelsOf(agentId: string): string[] {
    return [...(this.byAgent.get(agentId) ?? [])];
  }

  list(): ModelEntry[] {
    const entries: ModelEntry[] = [];
    for (const [agentId, ids] of this.byAgent) {
      for (const id of ids) entries.push({ id, ownedBy: agentId });
    }
    return entries.sort((a, b) => a.id.localeCompare(b.id));
  }
}
