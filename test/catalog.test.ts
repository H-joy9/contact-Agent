import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { loadCatalog } from "../src/agents/catalog.js";

const root = mkdtempSync(path.join(tmpdir(), "agw-catalog-"));
after(() => rmSync(root, { recursive: true, force: true }));

function write(name: string, value: unknown): string {
  const file = path.join(root, name);
  writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

const base = {
  id: "a",
  name: "Agent A",
  source: "native",
  status: "listed",
  detect: ["a"],
  launch: { kind: "path", bin: "a", args: [] },
};

describe("loadCatalog", () => {
  it("merges overrides by id, with override fields winning", () => {
    const snapshot = write("snapshot.json", {
      agents: [
        base,
        { ...base, id: "b", name: "B", detect: ["b"], launch: { kind: "path", bin: "b" } },
      ],
    });
    const overrides = write("overrides.json", {
      agents: [{ ...base, name: "A overridden", launch: { kind: "path", bin: "a2", args: ["--acp"] } }],
    });

    const result = loadCatalog({ snapshotPath: snapshot, overridesPath: overrides });
    const a = result.find((entry) => entry.id === "a");
    assert.equal(a?.name, "A overridden");
    assert.equal(a?.launch.bin, "a2");
    assert.equal(result.find((entry) => entry.id === "b")?.name, "B");
  });

  it("accepts a partial override and merges it with the snapshot entry", () => {
    const snapshot = write("partial-snapshot.json", { agents: [base] });
    const overrides = write("partial-overrides.json", {
      agents: [{ id: "a", launch: { kind: "path", bin: "a2", args: ["--override"] } }],
    });

    const result = loadCatalog({ snapshotPath: snapshot, overridesPath: overrides });
    const a = result.find((entry) => entry.id === "a");
    assert.equal(a?.name, "Agent A");
    assert.equal(a?.launch.bin, "a2");
    assert.deepEqual(a?.launch.args, ["--override"]);
    assert.deepEqual(a?.detect, ["a"]);
  });

  it("applies gitignored local overrides after the portable ones", () => {
    const snapshot = write("local-snapshot.json", { agents: [base] });
    const overrides = write("local-overrides.json", {
      agents: [{ id: "a", name: "portable", launch: { kind: "path", bin: "portable-bin" } }],
    });
    write("overrides.local.json", {
      agents: [{ id: "a", name: "local", launch: { kind: "path", bin: "local-bin" } }],
    });

    try {
      const result = loadCatalog({ snapshotPath: snapshot, overridesPath: overrides });
      const a = result.find((entry) => entry.id === "a");
      assert.equal(a?.name, "local");
      assert.equal(a?.launch.bin, "local-bin");
    } finally {
      rmSync(path.join(root, "overrides.local.json"), { force: true });
    }
  });

  it("rejects duplicate ids in the snapshot", () => {
    const snapshot = write("dup.json", { agents: [base, base] });
    assert.throws(
      () => loadCatalog({ snapshotPath: snapshot, overridesPath: path.join(root, "none.json") }),
      /duplicate agent id/,
    );
  });

  it("rejects invalid launch descriptors", () => {
    const snapshot = write("invalid.json", {
      agents: [{ ...base, launch: { kind: "npx" } }],
    });
    assert.throws(
      () => loadCatalog({ snapshotPath: snapshot, overridesPath: path.join(root, "none.json") }),
      /requires package/,
    );
  });

  it("loads the project catalog", () => {
    const entries = loadCatalog();
    assert.ok(entries.some((entry) => entry.id === "mock"));
    assert.ok(entries.some((entry) => entry.id === "claude-acp"));
  });
});
