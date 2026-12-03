import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { discover, markProbedOk } from "../src/agents/discovery.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { isWindows } from "../src/platform/paths.js";
import type { AgentEntry, AgentLaunch } from "../src/agents/types.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-discover-"));
const dataRoot = path.join(root, "data");
const extraDir = path.join(root, "tools");
const workspace = path.join(root, "ws");

function writeExec(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  if (isWindows) {
    writeFileSync(path.join(dir, `${name}.cmd`), "@echo off\r\n");
    return;
  }
  const file = path.join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
}

function agent(id: string, launch: AgentLaunch, rest: Partial<AgentEntry> = {}): AgentEntry {
  return {
    id,
    name: id,
    source: "native",
    status: "listed",
    detect: [],
    launch,
    ...rest,
  } as AgentEntry;
}

before(() => {
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("discovery with extra search roots", () => {
  it("reports an extra-dir hit as discovered but unverified", () => {
    writeExec(extraDir, "agw-extra-agent");
    const entry = agent("agw-extra-agent-id", { kind: "path", bin: "agw-extra-agent" });

    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { extraDirs: [extraDir] },
    });

    assert.equal(found.discovered, true);
    assert.equal(found.state, "unknown", "an extra-dir hit must not claim to be ready");
    assert.equal(found.resolvedVia, "extra");
    assert.equal(path.resolve(found.resolvedDir!), path.resolve(extraDir));
    assert.ok(found.path?.includes("agw-extra-agent"));
  });

  it("promotes the same agent to ready after a successful handshake", () => {
    const id = "agw-extra-agent-id";
    markProbedOk(id);
    const entry = agent(id, { kind: "path", bin: "agw-extra-agent" });

    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { extraDirs: [extraDir] },
    });
    assert.equal(found.state, "ready");
  });

  it("launches exactly what discovery found", async () => {
    const entry = agent("agw-extra-agent-id", { kind: "path", bin: "agw-extra-agent" });
    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { extraDirs: [extraDir] },
    });

    const launch = await resolveLaunch(entry, workspace, {
      dataRoot,
      overrides: { extraDirs: [extraDir] },
    });
    assert.equal(path.resolve(launch.command), path.resolve(found.path!));
  });

  it("keeps agents invisible when no search root contains them", () => {
    const entry = agent("agw-missing-agent-id", { kind: "path", bin: "agw-definitely-missing" });
    const [found] = discover([entry], { dataRoot, includeUnsupported: false });
    assert.equal(found.discovered, false);
    assert.equal(found.state, "not_installed");
    assert.equal(found.resolvedVia, undefined);
  });

  it("still requires npx dependencies to be present", () => {
    const entry = agent(
      "agw-npx-missing-requires",
      { kind: "npx", package: "some-pkg", version: "1.0.0" },
      { requires: ["agw-definitely-missing-dep"] },
    );
    const [found] = discover([entry], { dataRoot, includeUnsupported: false });
    assert.equal(found.discovered, false);
    assert.equal(found.state, "not_installed");
  });

  it("honours a per-agent path override over the search path", async () => {
    const nodeEntry = agent("agw-override-agent", { kind: "path", bin: "node" });
    const nodePath = process.execPath;
    assert.ok(path.isAbsolute(nodePath));

    const [found] = discover([nodeEntry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { pathOverrides: { "agw-override-agent": nodePath } },
    });
    assert.equal(found.discovered, true);
    assert.equal(found.resolvedVia, "override");
    assert.equal(path.resolve(found.path!), path.resolve(nodePath));

    const launch = await resolveLaunch(nodeEntry, workspace, {
      dataRoot,
      overrides: { pathOverrides: { "agw-override-agent": nodePath } },
    });
    assert.equal(path.resolve(launch.command), path.resolve(nodePath));
  });
});