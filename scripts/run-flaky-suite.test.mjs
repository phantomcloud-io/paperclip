import { test } from "node:test";
import assert from "node:assert/strict";
import { isRetriableFlake, FLAKE_SIGNATURES } from "./run-flaky-suite.mjs";

test("does not rerun a passing suite", () => {
  assert.equal(isRetriableFlake("all good CONNECTION_ENDED noise", 0), false);
});

test("reruns once when a failure carries the #254 CONNECTION_ENDED signature", () => {
  const output = "Error: db teardown ... CONNECTION_ENDED (16 events)";
  assert.equal(isRetriableFlake(output, 1), true);
});

test("does NOT rerun a real failure with no flake signature (no masking regressions)", () => {
  const output = "AssertionError: expected 200 to equal 500\n 1 failed";
  assert.equal(isRetriableFlake(output, 1), false);
});

test("signature list is tight (only infra flakes, not assertion text)", () => {
  assert.deepEqual(FLAKE_SIGNATURES, ["CONNECTION_ENDED"]);
});

test("respects a custom signature list", () => {
  assert.equal(isRetriableFlake("boom ECONN", 1, ["ECONN"]), true);
  assert.equal(isRetriableFlake("boom ECONN", 1, ["OTHER"]), false);
});
