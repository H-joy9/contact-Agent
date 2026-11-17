import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  executableCandidates,
  findExecutable,
  isExecutable,
  isWindows,
  platformDirs,
  searchPath,
} from "../src/platform/paths.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-paths-"));
after(() => rmSync(root, { recursive: true, force: true }));

function makeDir(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("findExecutable", () => {
  it("resolves a POSIX executable and ignores a non-executable file", () => {
    if (isWindows) return;
    const dir = makeDir("posix");
    const exec = path.join(dir, "myagent");
    writeFileSync(exec, "#!/bin/sh\nexit 0\n");
    chmodSync(exec, 0o755);
    const plain = path.join(dir, "notexec");
    writeFileSync(plain, "hello");
    chmodSync(plain, 0o644);

    assert.equal(findExecutable("myagent", { PATH: dir }), exec);
    assert.equal(findExecutable("notexec", { PATH: dir }), null);
  });

  it("resolves .cmd shims on Windows using PATHEXT", () => {
    if (!isWindows) return;
    const dir = makeDir("win");
    const cmd = path.join(dir, "myagent.cmd");
    writeFileSync(cmd, "@echo off\r\n");
    assert.equal(findExecutable("myagent", { PATH: dir, PATHEXT: ".CMD" }), cmd);
  });

  it("accepts absolute paths and rejects missing files", () => {
    const dir = makeDir("absolute");
    const file = path.join(dir, isWindows ? "agent.cmd" : "agent");
    writeFileSync(file, "x");
    if (!isWindows) chmodSync(file, 0o755);

    assert.equal(findExecutable(file), file);
    assert.equal(findExecutable(path.join(dir, "missing")), null);
  });

  it("handles spaces and non-ASCII directory names", () => {
    const dir = makeDir("dir with spaces 中文");
    const file = path.join(dir, isWindows ? "tool.cmd" : "tool");
    writeFileSync(file, "x");
    if (!isWindows) chmodSync(file, 0o755);

    assert.equal(findExecutable("tool", { PATH: dir, PATHEXT: ".CMD" }), file);
  });

  it("dedupes symlinked directories by realpath", () => {
    if (isWindows) return;
    const real = makeDir("real");
    const link = path.join(root, "link");
    try {
      symlinkSync(real, link, "dir");
    } catch {
      return;
    }
    const file = path.join(real, "linked");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);

    const resolved = findExecutable("linked", { PATH: `${link}${path.delimiter}${real}` });
    assert.equal(resolved, file);
  });
});

describe("candidates and path", () => {
  it("does not append extensions when the name already has one", () => {
    if (!isWindows) return;
    assert.deepEqual(executableCandidates("agent.cmd", { PATHEXT: ".CMD" }), ["agent.cmd"]);
  });

  it("keeps the original PATH entries and appends platform dirs", () => {
    const original = path.join(root, "custom");
    const result = searchPath({ PATH: original });
    assert.ok(result.split(path.delimiter).includes(original));
    for (const dir of platformDirs()) {
      assert.ok(result.split(path.delimiter).includes(dir));
    }
  });

  it("treats a directory as non-executable", () => {
    const dir = makeDir("directory-check");
    assert.equal(isExecutable(dir), false);
  });
});
