import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeExit, parseLegacyExit } from "../src/util/exit-code.js";

describe("describeExit", () => {
  it("recognizes an externally terminated process", () => {
    const exit = describeExit(1073807364, null);
    assert.equal(exit.kind, "terminated");
    assert.equal(exit.hex, "0x40010004");
    assert.match(exit.summary, /external process/);
  });

  it("recognizes Ctrl+C", () => {
    const exit = describeExit(0xc000013a, null);
    assert.equal(exit.kind, "killed");
    assert.equal(exit.hex, "0xC000013A");
  });

  it("recognizes real crashes", () => {
    const exit = describeExit(0xc0000005, null);
    assert.equal(exit.kind, "crashed");
    assert.equal(exit.hex, "0xC0000005");
    assert.match(exit.summary, /access violation/);
  });

  it("handles signed NTSTATUS values", () => {
    // Node sometimes surfaces the signed form of the same 32-bit value.
    const exit = describeExit(-1073741819, null); // 0xC0000005
    assert.equal(exit.kind, "crashed");
    assert.equal(exit.hex, "0xC0000005");
  });

  it("treats an unknown NTSTATUS as a crash", () => {
    const exit = describeExit(0xc0000999, null);
    assert.equal(exit.kind, "crashed");
    assert.match(exit.summary, /NTSTATUS/);
  });

  it("reports normal exits", () => {
    const exit = describeExit(0, null);
    assert.equal(exit.kind, "normal");
    assert.equal(exit.hex, "0x0");
  });

  it("reports a plain non-zero exit", () => {
    const exit = describeExit(1, null);
    assert.equal(exit.kind, "failed");
    assert.match(exit.summary, /code 1/);
  });

  it("reports signal termination", () => {
    const exit = describeExit(null, "SIGKILL");
    assert.equal(exit.kind, "signaled");
    assert.match(exit.summary, /SIGKILL/);
  });

  it("handles a missing code", () => {
    assert.equal(describeExit(null, null).kind, "unknown");
  });
});

describe("parseLegacyExit", () => {
  it("re-reads the old persisted message format", () => {
    const legacy = parseLegacyExit("agent exited (code=1073807364, signal=null)");
    assert.ok(legacy);
    assert.equal(legacy.code, 1073807364);
    assert.equal(legacy.signal, null);
    assert.equal(legacy.exit.kind, "terminated");
    assert.equal(legacy.exit.hex, "0x40010004");
  });

  it("keeps signal information", () => {
    const legacy = parseLegacyExit("agent exited (code=null, signal=SIGKILL)");
    assert.ok(legacy);
    assert.equal(legacy.signal, "SIGKILL");
    assert.equal(legacy.exit.kind, "signaled");
  });

  it("ignores unrelated messages", () => {
    assert.equal(parseLegacyExit("cannot resolve launch command for kimi"), null);
  });
});