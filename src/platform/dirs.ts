import { homedir } from "node:os";
import path from "node:path";
import { isWindows } from "./paths.js";

const APP = "contact-agent";

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_GATEWAY_DATA_DIR) return path.resolve(env.AGENT_GATEWAY_DATA_DIR);
  if (isWindows) {
    const appData = env.APPDATA || path.join(homedir(), "AppData", "Roaming");
    return path.join(appData, APP, "data");
  }
  if (process.platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", APP);
  }
  const xdg = env.XDG_DATA_HOME || path.join(homedir(), ".local", "share");
  return path.join(xdg, APP);
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_GATEWAY_CONFIG_DIR) return path.resolve(env.AGENT_GATEWAY_CONFIG_DIR);
  if (isWindows) {
    const appData = env.APPDATA || path.join(homedir(), "AppData", "Roaming");
    return path.join(appData, APP, "config");
  }
  if (process.platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", APP);
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  return path.join(xdg, APP);
}
