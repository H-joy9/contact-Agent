import { loadCatalog } from "../src/agents/catalog.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import spawn from "cross-spawn";

const agentId = process.argv[2];
if (!agentId) {
  console.log("usage: tsx scripts/probe-config.ts <agentId>");
  process.exit(1);
}

const catalog = loadCatalog();
const entry = catalog.find((e) => e.id === agentId);
if (!entry) {
  console.error("unknown agent:", agentId);
  process.exit(1);
}

const launch = await resolveLaunch(entry, process.cwd(), { dataRoot: "./data" });
const child = spawn(launch.command, launch.args, {
  cwd: process.cwd(),
  windowsHide: true,
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr?.on("data", (d) => console.error("[stderr]", d.toString().slice(0, 300)));

const app = client({ name: "probe" })
  .onRequest(methods.client.session.requestPermission, async () => ({
    outcome: { outcome: "cancelled" },
  }))
  .onNotification(methods.client.session.update, () => undefined);

const conn = app.connect(
  ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!)),
);

const init = await conn.agent.request(methods.agent.initialize, {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: {},
});
console.log("init capabilities:", JSON.stringify(init.agentCapabilities ?? {}).slice(0, 400));

const sess = (await conn.agent.request(methods.agent.session.new, {
  cwd: process.cwd(),
  mcpServers: [],
})) as Record<string, unknown>;
console.log("session/new keys:", Object.keys(sess));

const cfg = (sess.configOptions ?? []) as Array<Record<string, unknown>>;
console.log(
  "configOptions:",
  JSON.stringify(
    cfg.map((c) => ({
      id: c.id,
      category: c.category,
      type: c.type,
      current: c.currentValue,
      values: Array.isArray(c.options)
        ? (c.options as Array<Record<string, unknown>>).map((o) => o.value)
        : undefined,
    })),
    null,
    1,
  ),
);

// try switching the model option if present
const modelOpt = cfg.find((c) => c.category === "model");
if (modelOpt) {
  const values = (modelOpt.options as Array<Record<string, unknown>>) ?? [];
  const next = values.find((v) => v.value !== modelOpt.currentValue);
  if (next) {
    try {
      const resp = (await conn.agent.request(methods.agent.session.setConfigOption, {
        sessionId: sess.sessionId,
        configId: modelOpt.id,
        value: next.value,
      })) as Record<string, unknown>;
      const after = (resp.configOptions ?? []) as Array<Record<string, unknown>>;
      const m = after.find((c) => c.category === "model");
      console.log("set_config_option OK -> model now:", m?.currentValue);
    } catch (err) {
      console.log("set_config_option FAILED:", (err as Error).message.slice(0, 200));
    }
  }
} else {
  console.log("no model category option exposed");
}

child.kill();
process.exit(0);
