import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nowIso } from "../util/time.js";
import type { A2AArtifact, A2AMessage, A2AStatus, A2ATask, TaskState } from "./types.js";

export interface TaskRecord {
  id: string;
  contextId: string;
  agentId: string;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  text: string;
  statusMessage?: A2AMessage;
  artifacts?: A2AArtifact[];
  error?: { code: string; message: string };
}

const MAX_TASKS = 500;

function asTask(record: TaskRecord): A2ATask {
  const status: A2AStatus = {
    state: record.state,
    timestamp: record.updatedAt,
    ...(record.statusMessage ? { message: record.statusMessage } : {}),
  };
  return {
    kind: "task",
    id: record.id,
    contextId: record.contextId,
    status,
    ...(record.artifacts && record.artifacts.length > 0 ? { artifacts: record.artifacts } : {}),
    metadata: {
      agentId: record.agentId,
      createdAt: record.createdAt,
      ...(record.error ? { error: record.error } : {}),
    },
  };
}

export { asTask };

/** Durable task records so `tasks/get` survives a gateway restart. */
export class A2ATaskStore {
  private readonly file: string;
  private readonly records = new Map<string, TaskRecord>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "a2a", "tasks.json");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const list = JSON.parse(readFileSync(this.file, "utf8")) as TaskRecord[];
      for (const record of list) {
        if (record && typeof record.id === "string") this.records.set(record.id, record);
      }
    } catch {
      /* ignore a corrupt task index */
    }
  }

  private flush(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const records = [...this.records.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_TASKS);
      this.records.clear();
      for (const record of records) this.records.set(record.id, record);
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(records, null, 2), "utf8");
      renameSync(tmp, this.file);
    } catch {
      /* best effort */
    }
  }

  create(input: {
    id: string;
    contextId: string;
    agentId: string;
    state: TaskState;
  }): TaskRecord {
    const now = nowIso();
    const record: TaskRecord = {
      id: input.id,
      contextId: input.contextId,
      agentId: input.agentId,
      state: input.state,
      createdAt: now,
      updatedAt: now,
      text: "",
    };
    this.records.set(record.id, record);
    this.flush();
    return record;
  }

  get(id: string): TaskRecord | null {
    return this.records.get(id) ?? null;
  }

  update(id: string, patch: Partial<TaskRecord>): TaskRecord | null {
    const current = this.records.get(id);
    if (!current) return null;
    const next: TaskRecord = { ...current, ...patch, updatedAt: nowIso() };
    this.records.set(id, next);
    this.flush();
    return next;
  }

  listByContext(contextId: string): TaskRecord[] {
    return [...this.records.values()]
      .filter((record) => record.contextId === contextId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Newest-first records, optionally filtered by context. */
  list(contextId?: string): TaskRecord[] {
    return [...this.records.values()]
      .filter((record) => (contextId ? record.contextId === contextId : true))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Offset-based pagination over `list()`. */
  page(options: { contextId?: string; pageSize?: number; pageToken?: string }): {
    tasks: A2ATask[];
    nextPageToken?: string;
  } {
    const size = Math.min(Math.max(options.pageSize ?? 50, 1), 200);
    const offset = Number(options.pageToken ?? 0) || 0;
    const records = this.list(options.contextId);
    const slice = records.slice(offset, offset + size);
    const next = offset + size < records.length ? String(offset + size) : undefined;
    return {
      tasks: slice.map(asTask),
      ...(next ? { nextPageToken: next } : {}),
    };
  }

  toTask(id: string): A2ATask | null {
    const record = this.records.get(id);
    return record ? asTask(record) : null;
  }
}
