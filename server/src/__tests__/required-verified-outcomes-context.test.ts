/**
 * Task declares required outcomes in structured form on the run context bag.
 * Distinct from RepositoryDeliverySpec (materialization how).
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CODING_COMPLETION_POLICY } from "@paperclipai/shared";

import {
  PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY,
  attachRequiredVerifiedOutcomesPolicy,
  readAttachedRequiredVerifiedOutcomesPolicy,
} from "../services/phantom-run-metadata.js";

describe("paperclipRequiredVerifiedOutcomes (structured task declaration)", () => {
  it("attaches and reads requireAnyOf policy", () => {
    const context: Record<string, unknown> = {};
    attachRequiredVerifiedOutcomesPolicy(context, CODING_COMPLETION_POLICY);
    expect(context[PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY]).toMatchObject({
      version: 1,
      requireAnyOf: ["repository_pushed"],
    });
    expect(readAttachedRequiredVerifiedOutcomesPolicy(context)).toEqual({
      requireAnyOf: ["repository_pushed"],
    });
  });

  it("clears when policy is null", () => {
    const context: Record<string, unknown> = {};
    attachRequiredVerifiedOutcomesPolicy(context, { requireAnyOf: ["message_sent"] });
    attachRequiredVerifiedOutcomesPolicy(context, null);
    expect(readAttachedRequiredVerifiedOutcomesPolicy(context)).toBeNull();
  });

  it("heartbeat attaches structured policy when repository delivery attaches", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const heartbeatSrc = readFileSync(join(here, "../services/heartbeat.ts"), "utf8");
    expect(heartbeatSrc).toContain("attachRequiredVerifiedOutcomesPolicy");
    expect(heartbeatSrc).toContain("readAttachedRequiredVerifiedOutcomesPolicy");
    expect(heartbeatSrc).toContain("applyRequiredVerifiedOutcomeSuccessGate");
    expect(heartbeatSrc).toMatch(
      /attachRequiredVerifiedOutcomesPolicy\(context,\s*CODING_COMPLETION_POLICY\)/,
    );
  });
});
