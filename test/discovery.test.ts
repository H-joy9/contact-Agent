import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { initAgentState, markProbedOk, setAgentError } from "../src/agents/discovery.js";
import { findExecutable } from "../src/platform/paths.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-discovery-"));
after(() => rmSync(root, { recursive: true, force: true }));

describe("agent state persistence", () => {
  it("writes verdicts to the pinned data dir and rehydrates them after a restart", (t) => {
    if (!findExecutable("npx")) {
      t.skip("npx is not available");
      return;
    }

    initAgentState(root);
    markProbedOk("persist-ok");
    setAgentError("persist-err", { code: "E_BOOT", message: "boom" });

    const persisted = JSON.parse(
      readFileSync(path.join(root, "agent-state.json"), "utf8"),
    ) as { probedOk: string[]; errors: Record<string, { code: string }> };
    assert.deepEqual(persisted.probedOk, ["persist-ok"]);
    assert.equal(persisted.errors["persist-err"]?.code, "E_BOOT");

    const entries = [
      {
        id: "persist-ok",
        name: "Persist OK",
        source: "native",
        status: "listed",
        detect: ["persist-ok"],
        launch: { kind: "npx", package: "persist-ok", args: [] },
      },
      {
        id: "persist-err",
        name: "Persist Err",
        source: "native",
        status: "listed",
        detect: ["persist-err"],
        launch: { kind: "npx", package: "persist-err", args: [] },
      },
    ];
    const moduleUrl = pathToFileURL(path.resolve("src/agents/discovery.ts")).href;
    const code = `
      const { discover } = await import(${JSON.stringify(moduleUrl)});
      const agents = discover(${JSON.stringify(entries)}, { dataRoot: ${JSON.stringify(root)}, includeUnsupported: false });
      const byId = new Map(agents.map((agent) => [agent.id, agent]));
      if (byId.get("persist-ok")?.state !== "ready") {
        console.error("expected persisted verdict, got", byId.get("persist-ok")?.state);
        process.exit(1);
      }
      if (byId.get("persist-err")?.lastError?.code !== "E_BOOT") {
        console.error("expected persisted error, got", byId.get("persist-err")?.lastError);
        process.exit(1);
      }
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", code],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr || child.stdout);
  });
});
