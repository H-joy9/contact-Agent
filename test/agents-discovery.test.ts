import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { discover } from "../src/agents/discovery.js";
import { resolveLaunch } from "../src/agents/launcher.js";
import { isWindows } from "../src/platform/paths.js";
import type { AgentEntry, AgentLaunch } from "../src/agents/types.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-discover-"));
const dataRoot = path.join(root, "data");
const toolsDir = path.join(root, "tools");
const workspace = path.join(root, "ws");

function writeExec(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  if (isWindows) {
    const file = path.join(dir, `${name}.cmd`);
    writeFileSync(file, "@echo off\r\n");
    return file;
  }
  const file = path.join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return file;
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

describe("discovery with a per-agent path override", () => {
  it("discovers an agent pinned to a directory", () => {
    const id = "agw-dir-agent";
    const file = writeExec(toolsDir, "agw-dir-agent");
    const entry = agent(id, { kind: "path", bin: "agw-dir-agent" });

    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { pathOverrides: { [id]: toolsDir } },
    });

    assert.equal(found.discovered, true);
    assert.equal(found.state, "ready");
    assert.equal(found.resolvedVia, "override");
    assert.equal(path.resolve(found.path!), path.resolve(file));
  });

  it("discovers an agent pinned to the executable itself", () => {
    const id = "agw-file-agent";
    const file = writeExec(toolsDir, "agw-file-agent");
    const entry = agent(id, { kind: "path", bin: "agw-file-agent" });

    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { pathOverrides: { [id]: file } },
    });
    assert.equal(found.state, "ready");
    assert.equal(found.resolvedVia, "override");
    assert.equal(path.resolve(found.path!), path.resolve(file));
  });

  it("launches exactly what discovery found", async () => {
    const id = "agw-dir-agent";
    const entry = agent(id, { kind: "path", bin: "agw-dir-agent" });
    const overrides = { pathOverrides: { [id]: toolsDir } };

    const [found] = discover([entry], { dataRoot, includeUnsupported: false, overrides });
    const launch = await resolveLaunch(entry, workspace, { dataRoot, overrides });
    assert.equal(path.resolve(launch.command), path.resolve(found.path!));
  });

  it("keeps agents invisible when the override cannot be resolved", () => {
    const id = "agw-broken-agent";
    const entry = agent(id, { kind: "path", bin: "agw-definitely-missing" });

    const [found] = discover([entry], {
      dataRoot,
      includeUnsupported: false,
      overrides: { pathOverrides: { [id]: path.join(root, "empty-dir") } },
    });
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
});