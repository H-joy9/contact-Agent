import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
