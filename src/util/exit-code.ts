/**
 * Turns a child-process exit into something a human can act on.
 *
 * Windows reports NTSTATUS values as unsigned 32-bit integers, so a bare
 * `code=1073807364` tells nobody anything. The important distinction is:
 * exited normally / was killed / was force-terminated externally / crashed.
 */
export type ExitKind = "normal" | "failed" | "killed" | "terminated" | "crashed" | "signaled" | "unknown";

export interface ExitDescription {
  kind: ExitKind;
  /** Hex form of the code, when there is one. */
  hex?: string;
  /** One-line summary, safe to show in an API error or the UI. */
  summary: string;
}

/** Known NTSTATUS values worth naming explicitly. */
const NTSTATUS: Record<number, { kind: ExitKind; label: string }> = {
  0x40010004: {
    kind: "terminated",
    label: "terminated by an external process (debugger / Task Manager / console closed)",
  },
  0x40010005: { kind: "killed", label: "interrupted by Ctrl+C" },
  0x40010008: { kind: "killed", label: "interrupted by Ctrl+Break" },
  0xc000013a: { kind: "killed", label: "interrupted by Ctrl+C" },
  0xc0000005: { kind: "crashed", label: "access violation" },
  0xc00000fd: { kind: "crashed", label: "stack overflow" },
  0xc0000409: { kind: "crashed", label: "fail-fast (stack buffer overrun or abort)" },
  0xc0000142: { kind: "failed", label: "DLL initialization failed" },
  0xffffffff: { kind: "terminated", label: "force-terminated by another process" },
};

export interface LegacyExit {
  code: number | null;
  signal: string | null;
  exit: ExitDescription;
}

/**
 * Recognize the pre-decoding persisted format
 * `agent exited (code=1073807364, signal=null)` so old agent-state entries can
 * be shown with the readable summary instead of a bare number.
 */
export function parseLegacyExit(message: string): LegacyExit | null {
  const match = /^agent exited \(code=(-?\d+|null), signal=([^)]+)\)$/.exec(message.trim());
  if (!match) return null;
  const code = match[1] === "null" ? null : Number(match[1]);
  const signal = match[2] === "null" ? null : match[2];
  const safeCode = code !== null && Number.isFinite(code) ? code : null;
  return { code: safeCode, signal, exit: describeExit(safeCode, signal) };
}

export function describeExit(code: number | null, signal: string | null): ExitDescription {
  if (signal) {
    return { kind: "signaled", summary: `killed by signal ${signal}` };
  }
  if (code === null) {
    return { kind: "unknown", summary: "exited without an exit code" };
  }

  const unsigned = code >>> 0;
  const hex = `0x${unsigned.toString(16).toUpperCase()}`;
  const known = NTSTATUS[unsigned];
  if (known) {
    return { kind: known.kind, hex, summary: `${known.label} (${hex})` };
  }

  if (code === 0) return { kind: "normal", hex, summary: "exited normally" };
  if (code === 1) {
    // Ambiguous on Windows: a real failure, or a forced kill from taskkill.
    return { kind: "failed", hex, summary: "exited with code 1" };
  }
  if (unsigned >= 0xc0000000) {
    return { kind: "crashed", hex, summary: `crashed with NTSTATUS ${hex}` };
  }
  return { kind: "failed", hex, summary: `exited with code ${code}` };
}