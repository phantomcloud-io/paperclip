/**
 * Standing contract — VAN-241 production receipt (run c61b9fe3…, 2026-08-13).
 *
 * WHY THIS EXISTS
 * ---------------
 * After founder approve on Shirley Nguyen's coding run, Paperclip correctly kept
 * Done closed ("Delivery is still unverified…"). Durable hop map:
 *
 *   materialize        ✓  allMaterialized at 53ca84fe…
 *   observe            ✓  observationStatus=observed
 *   commit             ✓  headCommit=fb6176c0…, newCommits=1, dirty=false
 *   push               ✗  pushedRefs=[]
 *   evaluate           ✓  committed_not_pushed (+ commit_observed_unpushed evidence)
 *   mint repository_pushed  ✗
 *   heartbeat SUCCEEDED     ✗ MUST FAIL under Part 4c (was wrongly allowed in prod)
 *   founder review          must not open from a dishonest SUCCEEDED
 *
 * FIRST failed hop for trusted delivery = worker never pushed.
 * Part 4b (`repository_delivery_uncommitted`) does NOT apply — tree is clean.
 * Part 4c bans SUCCEEDED unless delivery status === delivered.
 *
 * Production note (2026-08-13): hosted Paperclip image lacked Part 4b strings and
 * the coding success-contract injection (`has_success_contract=false` on this run).
 * Even with Part 4b deployed, this shape would still have reached review — hence 4c.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RepositoryDeliverySpec } from "@paperclipai/shared";

import {
  REPOSITORY_DELIVERY_NOT_PUSHED_CODE,
  REPOSITORY_UNCOMMITTED_ONLY_CODE,
  applyCodingRepositoryDeliverySuccessGate,
  evaluateCodingRepositoryDeliverySuccessBan,
  evaluateRepositoryDeliveryReceipt,
  evaluateUncommittedOnlySuccessBan,
} from "../services/repository-delivery.js";

/** Minimal attached-spec = coding completion policy is in force for this run. */
const ATTACHED_SPEC = {
  version: 1,
  repos: [{ name: "paperclip" }],
} as unknown as RepositoryDeliverySpec;

/** Exact delivery fields from heartbeat_runs.result_json for c61b9fe3… */
const VAN241_C61B9FE3_RESULT_JSON = {
  repositoryMaterialization: {
    version: 1,
    allMaterialized: true,
    repos: [
      {
        url: "https://github.com/PhantomOrganization/paperclip",
        name: "paperclip",
        path: "/opt/_work/workspace/paperclip",
        status: "materialized",
        requestedRef: "HEAD",
        failureReason: null,
        resolvedCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
      },
    ],
  },
  repositoryDeliveryReceipt: {
    version: 1,
    repos: [
      {
        url: "https://github.com/PhantomOrganization/paperclip",
        name: "paperclip",
        baseCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
        headCommit: "fb6176c0bb585b9a988b1486b90615dbbb84b7f1",
        newCommits: [
          {
            sha: "fb6176c0bb585b9a988b1486b90615dbbb84b7f1",
            subject: "fix(ui): refresh organization after agent creation",
            authorName: "Shirley Nguyen",
            authorEmail: "shirley@example.invalid",
            committedAt: "2026-08-13T00:24:46+00:00",
            filesChanged: 3,
          },
        ],
        pushedRefs: [] as unknown[],
        localBranches: ["fix/van-241-org-refresh"],
        uncommittedFiles: 0,
        workingTreeDirty: false,
        observationStatus: "observed",
        observationFailureReason: null,
      },
    ],
  },
} as const;

describe("VAN-241 c61b9fe3 production fixture — committed_not_pushed blocks SUCCEEDED", () => {
  it("evaluates to committed_not_pushed (no repository_pushed)", () => {
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("committed_not_pushed");
    expect(evaluation.refs.some((r) => r.refType === "repository_pushed")).toBe(false);
    expect(evaluation.refs.some((r) => r.refType === "commit_observed_unpushed")).toBe(true);
  });

  it("uncommitted_only helper does NOT ban this shape (wrong diagnosis if it did)", () => {
    expect(
      evaluateUncommittedOnlySuccessBan({
        spec: ATTACHED_SPEC,
        resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
      }).ban,
    ).toBe(false);
  });

  it("required-outcome specialization bans SUCCEEDED (repository_delivery_not_pushed)", () => {
    const ban = evaluateCodingRepositoryDeliverySuccessBan({
      spec: ATTACHED_SPEC,
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(ban.ban).toBe(true);
    if (!ban.ban) throw new Error("expected ban");
    expect(ban.code).toBe(REPOSITORY_DELIVERY_NOT_PUSHED_CODE);
    expect(ban.reason).toBe("committed_not_pushed");
    expect(ban.message).toMatch(/never reached the remote|unpushed/i);
  });

  it("MUTATION: Observe-shaped pushedRefs flips status to delivered and lifts the ban", () => {
    const mutated = structuredClone(VAN241_C61B9FE3_RESULT_JSON) as {
      repositoryDeliveryReceipt: {
        repos: Array<{
          pushedRefs: Array<{
            remote: string;
            ref: string;
            commit: string;
            previousCommit: string;
            verifiedBy: string;
          }>;
        }>;
      };
    };
    mutated.repositoryDeliveryReceipt.repos[0].pushedRefs = [
      {
        remote: "https://github.com/PhantomOrganization/paperclip",
        ref: "refs/heads/fix/van-241-org-refresh",
        commit: "fb6176c0bb585b9a988b1486b90615dbbb84b7f1",
        previousCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
        verifiedBy: "ls-remote",
      },
    ];
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: mutated as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("delivered");
    expect(
      evaluateCodingRepositoryDeliverySuccessBan({
        spec: ATTACHED_SPEC,
        resultJson: mutated as unknown as Record<string, unknown>,
      }).ban,
    ).toBe(false);
    expect(evaluation.refs.some((r) => r.refType === "repository_pushed")).toBe(true);
  });

  it("MUTATION: if ban only checked uncommitted_only, this fixture would wrongly allow SUCCEEDED", () => {
    const onlyUncommittedHelper = evaluateUncommittedOnlySuccessBan({
      spec: ATTACHED_SPEC,
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    const requiredOutcomeBan = evaluateCodingRepositoryDeliverySuccessBan({
      spec: ATTACHED_SPEC,
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    // Production failure mode: narrow uncommitted helper green, required-outcome red.
    expect(onlyUncommittedHelper.ban).toBe(false);
    expect(requiredOutcomeBan.ban).toBe(true);
    if (!requiredOutcomeBan.ban) throw new Error("expected ban");
    expect(requiredOutcomeBan.code).not.toBe(REPOSITORY_UNCOMMITTED_ONLY_CODE);
  });

  it("terminal gate demotes provisional succeeded → failed for this production receipt", () => {
    const gated = applyCodingRepositoryDeliverySuccessGate({
      outcome: "succeeded",
      spec: ATTACHED_SPEC,
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(gated.outcome).toBe("failed");
    expect(gated.ban.ban).toBe(true);
    if (!gated.ban.ban) throw new Error("expected ban");
    expect(gated.ban.code).toBe(REPOSITORY_DELIVERY_NOT_PUSHED_CODE);
  });

  it("MUTATION: without an attached delivery spec, provisional succeeded is unchanged", () => {
    const gated = applyCodingRepositoryDeliverySuccessGate({
      outcome: "succeeded",
      spec: null,
      resultJson: VAN241_C61B9FE3_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(gated.outcome).toBe("succeeded");
    expect(gated.ban.ban).toBe(false);
  });

  it("heartbeat terminal wires generic required-outcome gate after materialization OK", () => {
    // Source guard: deleting the call from heartbeat.ts must fail this test.
    const here = dirname(fileURLToPath(import.meta.url));
    const heartbeatSrc = readFileSync(join(here, "../services/heartbeat.ts"), "utf8");
    expect(heartbeatSrc).toContain("applyRequiredVerifiedOutcomeSuccessGate");
    expect(heartbeatSrc).toContain("readAttachedRequiredVerifiedOutcomesPolicy");
    expect(heartbeatSrc).toMatch(
      /applyRequiredVerifiedOutcomeSuccessGate\(\{\s*outcome,\s*policy: requiredOutcomePolicy/,
    );
  });

  it("specialization delegates into the generic required-outcome gate (not a Git-only terminal architecture)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoDeliverySrc = readFileSync(join(here, "../services/repository-delivery.ts"), "utf8");
    expect(repoDeliverySrc).toContain("applyRequiredVerifiedOutcomeSuccessGate");
    expect(repoDeliverySrc).toContain("CODING_COMPLETION_POLICY");
    const genericGateSrc = readFileSync(
      join(here, "../services/required-verified-outcome-gate.ts"),
      "utf8",
    );
    expect(genericGateSrc).toContain("evidenceSatisfiesVerifiedOutcomePolicy");
    expect(genericGateSrc).not.toMatch(/repository_pushed|pushedRefs/);
  });
});
