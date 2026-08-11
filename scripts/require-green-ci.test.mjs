import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateRequiredChecks, normalizeChecks } from "./require-green-ci.mjs";

test("allows deploy when every required context is green", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify", "Scenario Contract Suite"],
    checks: [
      { name: "verify", state: "success" },
      { name: "Scenario Contract Suite", state: "success" },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.blocking, []);
});

test("#271: blocks deploy when a required context FAILED", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify", "Scenario Contract Suite"],
    checks: [
      { name: "verify", state: "failure" },
      { name: "Scenario Contract Suite", state: "success" },
    ],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.blocking, [{ name: "verify", state: "failure" }]);
});

test("blocks deploy while a required context is still PENDING", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify"],
    checks: [{ name: "verify", state: "pending" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocking[0].state, "pending");
});

test("takes the worst state when a context reports multiple runs", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify"],
    checks: [
      { name: "verify", state: "success" },
      { name: "verify", state: "failure" },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocking[0].state, "failure");
});

test("missing required context is tolerated (warn) without --strict-missing", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify"],
    checks: [],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, [{ name: "verify", state: "missing" }]);
});

test("missing required context BLOCKS under --strict-missing", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify"],
    checks: [],
    strictMissing: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocking[0].state, "missing");
});

test("a failing check still blocks even when another required check is only missing", () => {
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify", "Scenario Contract Suite"],
    checks: [{ name: "verify", state: "failure" }],
  });
  assert.equal(result.ok, false);
  assert.ok(result.blocking.some((b) => b.name === "verify" && b.state === "failure"));
});

test("normalizeChecks maps completed check-runs by conclusion", () => {
  const normalized = normalizeChecks({
    checkRuns: [
      { name: "verify", status: "completed", conclusion: "success" },
      { name: "build", status: "completed", conclusion: "failure" },
      { name: "flaky", status: "completed", conclusion: "timed_out" },
      { name: "skipped-lane", status: "completed", conclusion: "skipped" },
      { name: "running", status: "in_progress", conclusion: null },
    ],
  });
  assert.deepEqual(normalized, [
    { name: "verify", state: "success" },
    { name: "build", state: "failure" },
    { name: "flaky", state: "failure" },
    { name: "skipped-lane", state: "success" },
    { name: "running", state: "pending" },
  ]);
});

test("normalizeChecks maps legacy commit statuses by state", () => {
  const normalized = normalizeChecks({
    statuses: [
      { context: "legacy-ci", state: "success" },
      { context: "legacy-lint", state: "error" },
      { context: "legacy-slow", state: "pending" },
    ],
  });
  assert.deepEqual(normalized, [
    { name: "legacy-ci", state: "success" },
    { name: "legacy-lint", state: "failure" },
    { name: "legacy-slow", state: "pending" },
  ]);
});

test("end-to-end: a red check-run for a required context blocks the deploy", () => {
  const checks = normalizeChecks({
    checkRuns: [
      { name: "verify", status: "completed", conclusion: "failure" },
      { name: "Scenario Contract Suite", status: "completed", conclusion: "success" },
    ],
  });
  const result = evaluateRequiredChecks({
    requiredContexts: ["verify", "Scenario Contract Suite"],
    checks,
  });
  assert.equal(result.ok, false);
});
