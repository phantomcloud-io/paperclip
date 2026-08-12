import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * Pure env predicate — mirrored from embedded-postgres-gate.ts so the
 * fail-closed posture is unit-testable without importing vitest/db.
 */
function embeddedPostgresRequiredByEnv(env) {
  return (
    env.PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED === "1" ||
    env.PAPERCLIP_SCENARIO_CONTRACT_REQUIRED === "1" ||
    env.CI === "true"
  );
}

test("local ad-hoc (no CI / REQUIRED) may skip", () => {
  assert.equal(embeddedPostgresRequiredByEnv({}), false);
});

test("CI forces fail-closed", () => {
  assert.equal(embeddedPostgresRequiredByEnv({ CI: "true" }), true);
});

test("PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED=1 forces fail-closed", () => {
  assert.equal(
    embeddedPostgresRequiredByEnv({ PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED: "1" }),
    true,
  );
});

test("PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1 forces fail-closed", () => {
  assert.equal(
    embeddedPostgresRequiredByEnv({ PAPERCLIP_SCENARIO_CONTRACT_REQUIRED: "1" }),
    true,
  );
});
