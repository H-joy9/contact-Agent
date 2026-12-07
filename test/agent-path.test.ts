import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { createContext, type AppContext } from "../src/app.js";
import type { Config } from "../src/config.js";
import { buildServer } from "../src/http/server.js";
import { createLogger } from "../src/logger.js";
import { isWindows } from "../src/platform/paths.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-agent-path-"));

const config: Config = {
  port: 0,
  host: "127.0.0.1",
  token: undefined,
  dataDir: path.join(root, "data"),
  workspaceRoots: [],
  approvalTimeoutMs: 10_000,
  defaultApproval: "ask",
  startTimeoutMs: 1_500,
  maxConcurrentSessions: 4,
  evictIdle: true,
  multiplex: (process.env.AGW_TEST_MULTIPLEX === "on" ? "on" : "off") as Config["multiplex"],
  poolByWorkspace: false,
  agentIdleMs: 600_000,
  maxAgentProcesses: 8,
  allowProbe: false,
  maxBufferEvents: 10_000,
  maxBufferBytes: 8 * 1024 * 1024,
  agentPathOverrides: {},
  logLevel: "silent",
  catalogPath: undefined,
  webRoot: path.join(root, "web-not-built"),
};

/** An executable that exists but does not speak ACP. */
const NOT_AN_AGENT = isWindows
  ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe")
  : "/bin/true";

let server: FastifyInstance;
let ctx: AppContext;
let base: string;

before(async () => {
  ctx = createContext(config, createLogger("silent"));
  server = await buildServer(ctx);
  base = await server.listen({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  try {
    await ctx.manager.closeAll();
  } catch {
    /* ignore */
  }
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

async function putPath(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/v1/agents/mock/path`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe("PUT /v1/agents/:id/path", () => {
  it("verifies the executable with a real ACP handshake before saving", async () => {
    const result = await putPath({ path: process.execPath });
    assert.equal(result.status, 200);
    assert.equal(path.resolve(result.body.resolvedPath), path.resolve(process.execPath));
    assert.equal(result.body.settings.agentPathOverrides.mock, process.execPath);
    assert.equal(result.body.agent.resolvedVia, "override");
    assert.equal(result.body.agent.state, "ready");
  });

  it("rejects an executable that exists but cannot speak ACP", async (t) => {
    if (!existsSync(NOT_AN_AGENT)) {
      t.skip(`fixture not available: ${NOT_AN_AGENT}`);
      return;
    }
    await putPath({ path: null });

    const result = await putPath({ path: NOT_AN_AGENT });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.details.stage, "probe");
    assert.equal(
      ctx.settings.get().agentPathOverrides.mock,
      undefined,
      "a failed handshake must not be persisted",
    );
  });

  it("saves without a handshake when verify is false", async (t) => {
    if (!existsSync(NOT_AN_AGENT)) {
      t.skip(`fixture not available: ${NOT_AN_AGENT}`);
      return;
    }
    const result = await putPath({ path: NOT_AN_AGENT, verify: false });
    assert.equal(result.status, 200);
    assert.equal(path.resolve(result.body.settings.agentPathOverrides.mock), path.resolve(NOT_AN_AGENT));
    await putPath({ path: null });
  });

  it("rejects a path that does not exist", async () => {
    const result = await putPath({ path: path.join(root, "does-not-exist") });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "INVALID_REQUEST");
    assert.equal(ctx.settings.get().agentPathOverrides.mock, undefined);
  });
});