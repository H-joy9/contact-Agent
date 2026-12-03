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

  it("uses a per-agent override file above everything else", () => {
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

  it("accepts a directory override containing the executable", () => {
    // npm global layout: <dir>/kimi, <dir>/kimi.cmd
    const bin = unique("dir-agent");
    const dir = path.join(root, "tools");
    const file = writeExec(dir, bin);
    const entry = agent({ launch: { kind: "path", bin } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: dir } },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "override");
    assert.equal(path.resolve(resolved.command), path.resolve(file));
  });

  it("finds the executable in a same-name subdirectory (qoder layout)", () => {
    // ~/.qoder/bin/qodercli/qodercli.exe
    const bin = unique("nested-agent");
    const parent = path.join(root, "qoder-bin");
    const file = writeExec(path.join(parent, bin), bin);
    const entry = agent({ launch: { kind: "path", bin } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: parent } },
    });
    assert.ok(resolved, "one level of <dir>/<bin>/<bin> must be supported");
    assert.equal(path.resolve(resolved.command), path.resolve(file));
  });

  it("strips the quotes Windows 'Copy as path' adds", () => {
    const nodePath = findExecutable("node");
    assert.ok(nodePath);
    const entry = agent({ launch: { kind: "path", bin: unique("no-such-bin") } });

    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: `"${nodePath}"` } },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "override");
    assert.equal(path.resolve(resolved.command), path.resolve(nodePath));
  });

  it("ignores a relative override and falls back to automatic resolution", () => {
    const entry = agent({ launch: { kind: "path", bin: unique("nowhere") } });
    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: "relative/dir" } },
    });
    assert.equal(resolved, null);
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

    const resolved = resolveCommand({ entry, dataRoot });
    assert.ok(resolved);
    assert.equal(resolved.via, "managed");
    assert.equal(path.resolve(resolved.command), path.resolve(managed));
  });

  it("falls back to PATH when the managed directory is empty (kimi regression)", () => {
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

  it("does not add the npx bootstrap args when overridden to a local executable", () => {
    const entry = agent({
      launch: { kind: "npx", package: "@scope/pkg", version: "1.2.3", args: ["--acp"] },
    });
    const resolved = resolveCommand({
      entry,
      dataRoot,
      overrides: { pathOverrides: { [entry.id]: process.execPath } },
    });
    assert.ok(resolved);
    assert.equal(resolved.via, "override");
    assert.deepEqual(resolved.args, ["--acp"], "local shim must not receive '-y pkg@version'");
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
});