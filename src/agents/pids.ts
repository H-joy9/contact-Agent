import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isWindows } from "../platform/paths.js";
import { nowIso } from "../util/time.js";

export interface PidRecord {
  pid: number;
  command: string;
  started: string;
}

function filePath(dataRoot: string): string {
  return path.join(dataRoot, "agents.pids.json");
}

function read(dataRoot: string): PidRecord[] {
  const file = filePath(dataRoot);
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PidRecord[];
  } catch {
    return [];
  }
}

function write(dataRoot: string, records: PidRecord[]): void {
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(filePath(dataRoot), JSON.stringify(records, null, 2), "utf8");
}

export function recordPid(dataRoot: string, pid: number, command: string): void {
  const records = read(dataRoot).filter((r) => r.pid !== pid);
  records.push({ pid, command, started: nowIso() });
  write(dataRoot, records);
}

export function unrecordPid(dataRoot: string, pid: number): void {
  write(
    dataRoot,
    read(dataRoot).filter((r) => r.pid !== pid),
  );
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function commandOf(pid: number): string | null {
  try {
    if (isWindows) {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
      });
      const first = out.split(/\r?\n/).find((line) => line.trim().startsWith('"'));
      return first ? first.split('","')[0]?.replace(/^"/, "") ?? null : null;
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export function killTreeByPid(pid: number): void {
  if (isWindows) {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export function cleanupStale(dataRoot: string): PidRecord[] {
  const records = read(dataRoot);
  const killed: PidRecord[] = [];
  const remaining: PidRecord[] = [];

  for (const record of records) {
    if (!isAlive(record.pid)) continue;
    const actual = commandOf(record.pid);
    const expected = path.basename(record.command.split(" ")[0] ?? "").toLowerCase();
    const matches = actual === null || actual.toLowerCase().includes(expected.replace(/\.(cmd|exe)$/i, ""));
    if (!matches) continue;
    killTreeByPid(record.pid);
    killed.push(record);
  }

  write(dataRoot, remaining);
  return killed;
}
