import { createContext } from "./app.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http/server.js";
import { createLogger } from "./logger.js";

const config = loadConfig();
const log = createLogger(config.logLevel);
const ctx = createContext(config, log);
const server = await buildServer(ctx);

await server.listen({ host: config.host, port: config.port });
log.info({ host: config.host, port: config.port, dataDir: config.dataDir }, "agent gateway listening");

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "shutting down");
  // Windows gives a closing console roughly 10s before it force-terminates us.
  // Don't let one stuck agent keep the whole process alive past that window.
  const force = setTimeout(() => process.exit(1), 8_000);
  force.unref();
  try {
    await ctx.manager.closeAll();
  } catch {
    /* ignore */
  }
  try {
    await server.close();
  } catch {
    /* ignore */
  }
  clearTimeout(force);
  process.exit(0);
}

// SIGINT/SIGTERM: Ctrl+C / process managers.
// SIGHUP: the console window was closed (Windows).
// SIGBREAK: Ctrl+Break / terminal close on some hosts.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
  try {
    process.on(signal, () => void shutdown(signal));
  } catch {
    /* not every platform knows every signal */
  }
}
