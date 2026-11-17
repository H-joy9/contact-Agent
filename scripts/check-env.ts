import { loadCatalog } from "../src/agents/catalog.js";
import { resolveLaunch } from "../src/agents/launcher.js";

const e = loadCatalog().find((x) => x.id === "claude-acp");
if (!e) {
  console.error("claude-acp not found");
  process.exit(1);
}
const l = await resolveLaunch(e, process.cwd(), { dataRoot: "./data" });
console.log("EXEC =", l.env.CLAUDE_CODE_EXECUTABLE ?? "(missing)");
