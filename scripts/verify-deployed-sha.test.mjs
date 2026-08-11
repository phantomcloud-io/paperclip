import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateDeployedSha } from "./verify-deployed-sha.mjs";

const SHA_A = "0123456789abcdef0123456789abcdef01234567";
const SHA_B = "fedcba9876543210fedcba9876543210fedcba98";

test("passes when the running fullSha matches the expected SHA", () => {
  const result = evaluateDeployedSha({
    expectedSha: SHA_A,
    body: { status: "ok", source: "env", git: { available: true, fullSha: SHA_A } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "match");
  assert.equal(result.actualSha, SHA_A);
});

test("is case-insensitive on the SHA comparison", () => {
  const result = evaluateDeployedSha({
    expectedSha: SHA_A.toUpperCase(),
    body: { source: "env", git: { available: true, fullSha: SHA_A } },
  });
  assert.equal(result.ok, true);
});

test("fails (blocks deploy) when the running SHA is a different commit", () => {
  const result = evaluateDeployedSha({
    expectedSha: SHA_A,
    body: { source: "env", git: { available: true, fullSha: SHA_B } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "sha_mismatch");
  assert.equal(result.actualSha, SHA_B);
});

test("fails when the running artifact cannot report its own SHA", () => {
  const result = evaluateDeployedSha({
    expectedSha: SHA_A,
    body: { source: "unavailable", git: { available: false, unavailableReason: "git_unavailable" } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "running_sha_unavailable");
});

test("fails when the version payload is missing the git field", () => {
  const result = evaluateDeployedSha({ expectedSha: SHA_A, body: { status: "ok" } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "git_field_missing");
});

test("fails when the response is not an object (e.g. an HTML error page)", () => {
  const result = evaluateDeployedSha({ expectedSha: SHA_A, body: "<html>502</html>" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "response_not_object");
});

test("fails when the expected SHA is not a full 40-hex SHA", () => {
  const result = evaluateDeployedSha({
    expectedSha: "main",
    body: { git: { available: true, fullSha: SHA_A } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "expected_sha_invalid");
});

test("fails when the running SHA is malformed", () => {
  const result = evaluateDeployedSha({
    expectedSha: SHA_A,
    body: { git: { available: true, fullSha: "deadbeef" } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "running_sha_malformed");
});
