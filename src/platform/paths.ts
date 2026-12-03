import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const isWindows = process.platform === "win32";

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || (isWindows && p.startsWith("~\\"))) {
    return path.join(homedir(), p.slice(2));
  }
  return p;
}

export function platformDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  if (isWindows) {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appData, "npm"),
      path.join(local, "pnpm"),
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
      path.join(home, "scoop", "shims"),
      path.join(local, "Volta", "bin"),
      path.join(appData, "fnm"),
      path.join(appData, "nvm"),
      path.join(env.ProgramFiles || "C:\\Program Files", "nodejs"),
    ];
  }

  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".local", "share", "pnpm"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/snap/bin",
  ];
  if (process.platform === "darwin") {
    dirs.unshift("/opt/homebrew/bin", "/opt/local/bin");
  }
  return dirs;
}

/**
 * `extraDirs` are appended after PATH and the platform defaults, so a user
 * directory can add missing tools but never shadow a system command.
 */
export function searchPath(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: string[] = [],
): string {
  const raw = env.PATH ?? env.Path ?? "";
  const parts = raw.split(path.delimiter).filter(Boolean);
  const seen = new Set<string>();
  const all: string[] = [];
  for (const dir of [...parts, ...platformDirs(env), ...extraDirs]) {
    const key = isWindows ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(dir);
  }
  return all.join(path.delimiter);
}

export function executableCandidates(bin: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!isWindows) return [bin];
  if (path.extname(bin)) return [bin];
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return [bin, ...exts.map((ext) => bin + ext.toLowerCase())];
}

export function isExecutable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (!isWindows) accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function findExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: string[] = [],
): string | null {
  const expanded = expandHome(bin);
  const looksLikePath =
    path.isAbsolute(expanded) || expanded.includes("/") || (isWindows && expanded.includes("\\"));

  if (looksLikePath) {
    return isExecutable(expanded) ? safeRealpath(expanded) : null;
  }

  for (const dir of searchPath(env, extraDirs).split(path.delimiter).filter(Boolean)) {
    for (const name of executableCandidates(expanded, env)) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return safeRealpath(candidate);
    }
  }
  return null;
}

export function isWsl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}
