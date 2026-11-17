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
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
