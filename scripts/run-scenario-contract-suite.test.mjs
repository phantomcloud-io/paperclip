import { test } from "node:test";
import assert from "node:assert/strict";
import { classifySuite, RECOGNIZED_TEST_RE } from "./run-scenario-contract-suite.mjs";

test("absent directory classifies as absent (Lane B not landed)", () => {
  assert.equal(classifySuite({ exists: false, files: [] }), "absent");
});

test("present-but-empty directory classifies as empty", () => {
  assert.equal(classifySuite({ exists: true, files: [] }), "empty");
});

test("recognized *.test.ts files make the suite ready", () => {
  assert.equal(
    classifySuite({ exists: true, files: ["server/src/__tests__/scenario-contract/proxy.test.ts"] }),
    "ready",
  );
});

test("accepts *.spec.ts and js/tsx/mts/cts variants (naming can't dodge the gate)", () => {
  for (const file of ["a.spec.ts", "b.test.tsx", "c.spec.mts", "d.test.cts", "e.spec.js", "f.test.mjs"]) {
    assert.equal(classifySuite({ exists: true, files: [file] }), "ready", file);
  }
});

test("directory with files but no recognized tests is misnamed (fatal, not skipped)", () => {
  assert.equal(
    classifySuite({ exists: true, files: ["helpers.ts", "fixtures.json", "README.md"] }),
    "misnamed",
  );
});

test("recognized tests win even alongside helper files", () => {
  assert.equal(
    classifySuite({ exists: true, files: ["helpers.ts", "proxy.test.ts"] }),
    "ready",
  );
});

test("RECOGNIZED_TEST_RE does not match plain source files", () => {
  assert.equal(RECOGNIZED_TEST_RE.test("contract.ts"), false);
  assert.equal(RECOGNIZED_TEST_RE.test("contract-test-helpers.ts"), false);
});
