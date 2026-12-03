import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { findExecutable, isWindows } from "../src/platform/paths.js";
import { resolveCommand } from "../src/agents/resolve-command.js";
import type { AgentEntry, AgentLaunch } from "../src/agents/types.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-resolve-"));
const dataRoot = path.join(root, "data");
const extraDir = path.join(root, "extra");
const bundledRoot = path.join(root, "bundled");
let counter = 0;

function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid}-${counter}`;
}

/** Create a file `findExecutable` will accept as a command. */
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

function agent(overrides: Partial<AgentEntry> & { launch: AgentLaunch }): AgentEntry {
  return {
    id: unique("agent"),
    name: "Test Agent",
    source: "native",
    status: "listed",
    detect: [],
    ...overrides,
  } as AgentEntry;
}

before(() => {
  mkdirSync(extraDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("resolveCommand", () => {
  it("resolves a path-kind command through PATH", () => {
    const entry = agent({ launch: { kind: "path", bin: "node" } });
    const resolved = resolveCommand({ entry, dataRoot });
    assert.ok(resolved);
    assert.equal(resolved.via, "path");
    assert.match(path.basename(resolved.command), /^node(\.exe)?$/i);
  });

  it("finds a command in an extra directory", () => {
    const bin = unique("extra-agent");
    writeExec(extraDir, bin);
    const entry = agent({ launch: { kind: "path", bin } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { extraDirs: [extraDir] },
    });
    assert.ok(resolved, "extra directory should make the agent discoverable");
    assert.equal(resolved.via, "extra");
    assert.equal(path.resolve(resolved.hitDir!), path.resolve(extraDir));
  });

  it("lets PATH win over an extra directory with the same name", () => {
    const shadowDir = path.join(root, "shadow");
    const shadow = writeExec(shadowDir, "node");
    const entry = agent({ launch: { kind: "path", bin: "node" } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { extraDirs: [shadowDir] },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "path", "extra dirs must not shadow system commands");
    assert.notEqual(path.resolve(resolved.command), path.resolve(shadow));
  });

  it("honours a per-agent path override above everything else", () => {
    const nodePath = findExecutable("node");
    assert.ok(nodePath);
    const entry = agent({ launch: { kind: "path", bin: unique("no-such-bin") } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: nodePath } },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "override");
    assert.equal(path.resolve(resolved.command), path.resolve(nodePath));
  });

  it("prefers the managed install directory for binary agents", () => {
    // Managed installs drop the binary under its exact name (e.g. kimi.exe).
    const bin = isWindows ? `${unique("managed-bin")}.exe` : unique("managed-bin");
    const entry = agent({ launch: { kind: "binary", bin } });
    const dir = path.join(dataRoot, "agents", entry.id);
    mkdirSync(dir, { recursive: true });
    const managed = path.join(dir, bin);
    writeFileSync(managed, "binary");
    if (!isWindows) chmodSync(managed, 0o755);

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: {} },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "managed");
    assert.equal(path.resolve(resolved.command), path.resolve(managed));
  });

  it("falls back to PATH when the managed directory is empty (kimi regression)", () => {
    // `kimi` is a binary distribution installed globally by npm, so it only
    // exists on PATH. Discovery used to see it while launching failed.
    const entry = agent({
      launch: { kind: "binary", bin: unique("missing-binary") },
      detect: ["node"],
    });
    const resolved = resolveCommand({ entry, dataRoot });
    assert.ok(resolved, "PATH fallback must resolve the same command discovery reports");
    assert.match(path.basename(resolved.command), /^node(\.exe)?$/i);
    assert.equal(resolved.via, "path");
  });

  it("builds npx args with the pinned package", () => {
    const entry = agent({
      launch: { kind: "npx", package: "@scope/pkg", version: "1.2.3", args: ["--acp"] },
    });
    const resolved = resolveCommand({ entry, dataRoot });
    assert.ok(resolved);
    assert.equal(resolved.via, "npx");
    assert.deepEqual(resolved.args, ["-y", "@scope/pkg@1.2.3", "--acp"]);
  });

  it("resolves bundled commands inside node_modules/.bin", () => {
    const bin = unique("bundled-bin");
    const file = writeExec(path.join(bundledRoot, "node_modules", ".bin"), bin);
    const entry = agent({ launch: { kind: "bundled", bin } });

    const resolved = resolveCommand({ entry, dataRoot, root: bundledRoot });
    assert.ok(resolved);
    assert.equal(resolved.via, "bundled");
    assert.equal(path.resolve(resolved.command), path.resolve(file));
  });

  it("expands ${ROOT} in args", () => {
    const entry = agent({
      launch: { kind: "path", bin: "node", args: ["${ROOT}/agent.js"] },
    });
    const resolved = resolveCommand({ entry, dataRoot, root: bundledRoot });
    assert.ok(resolved);
    assert.deepEqual(resolved.args, [`${bundledRoot}/agent.js`]);
  });

  it("ignores unusable extra directories", () => {
    const entry = agent({ launch: { kind: "path", bin: unique("nowhere") } });
    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { extraDirs: ["relative/dir", path.join(root, "does-not-exist")] },
    });
    assert.equal(resolved, null);
  });
});