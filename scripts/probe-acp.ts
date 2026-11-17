import { loadCatalog } from "../src/agents/catalog.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { probeAgent } from "../src/core/acp-host.js";
import { loadConfig } from "../src/config.js";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const config = loadConfig();
const catalog = loadCatalog();
const agentId = arg("agent");
const workspace = arg("workspace") ?? process.cwd();

if (!agentId) {
  console.log("usage: npm run probe -- --agent <id> --workspace <abs-path>");
  console.log("agents:", catalog.map((a) => a.id).join(", "));
  process.exit(1);
}

const entry = catalog.find((a) => a.id === agentId);
if (!entry) {
  console.error(`unknown agent: ${agentId}`);
  process.exit(1);
}

const launch = await resolveLaunch(entry, workspace, { dataRoot: config.dataDir });
console.log(JSON.stringify({ agent: entry.id, command: launch.command, args: launch.args }, null, 2));

const result = await probeAgent(launch, config.startTimeoutMs);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
