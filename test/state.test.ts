import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ModelRegistry } from "../src/compat/models.js";
import { GatewayError } from "../src/core/errors.js";
import { assertTransition, canTransition } from "../src/core/state.js";

describe("session state machine", () => {
  it("allows the happy path", () => {
    assert.equal(canTransition("starting", "ready"), true);
    assert.equal(canTransition("ready", "busy"), true);
    assert.equal(canTransition("busy", "waiting_approval"), true);
    assert.equal(canTransition("waiting_approval", "busy"), true);
    assert.equal(canTransition("busy", "ready"), true);
    assert.equal(canTransition("ready", "closed"), true);
  });

  it("rejects illegal transitions", () => {
    assert.equal(canTransition("closed", "ready"), false);
    assert.equal(canTransition("ready", "waiting_approval"), false);
    assert.throws(() => assertTransition("closed", "ready"), GatewayError);
  });
});

/** Minimal ACP `configOptions` payload carrying a model select. */
function modelOption(values: string[]): Record<string, unknown> {
  return {
    id: "model",
    category: "model",
    options: values.map((value) => ({ value, name: value })),
  };
}

describe("model registry", () => {
  it("replaces the list on every observation, so removals stick", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agw-models-"));
    try {
      const registry = new ModelRegistry(dir);
      registry.record("agent-a", [modelOption(["m1", "m2"])]);
      registry.record("agent-a", [modelOption(["m2", "m3"])]);
      assert.deepEqual(registry.modelsOf("agent-a").sort(), ["m2", "m3"]);

      // A session that reports no model option must not erase what is known
      // (some agents only answer once a proper prompt exists).
      registry.record("agent-a", []);
      assert.deepEqual(registry.modelsOf("agent-a").sort(), ["m2", "m3"]);

      // An explicit refresh is authoritative — even when the answer is "none".
      registry.refresh("agent-a", []);
      assert.deepEqual(registry.modelsOf("agent-a"), []);
      const persisted = JSON.parse(readFileSync(path.join(dir, "models.json"), "utf8")) as Record<
        string,
        string[]
      >;
      assert.equal(persisted["agent-a"], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists observations across instances", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agw-models-"));
    try {
      new ModelRegistry(dir).record("agent-b", [modelOption(["x1"])]);
      assert.deepEqual(new ModelRegistry(dir).modelsOf("agent-b"), ["x1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
