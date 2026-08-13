/**
 * Standing contract — VAN-241 production receipt (run a12d9dc9…, 2026-08-12).
 *
 * WHY THIS EXISTS
 * ---------------
 * Layer-1 smoke progressed through Proxy → dispatch → Phantom SUCCEEDED →
 * founder review/approval, then Paperclip correctly refused Done with
 * "Delivery is still unverified."
 *
 * Durable hop map (do not re-infer from the UI string alone):
 *
 *   materialize        ✓  allMaterialized at 53ca84fe…
 *   observe            ✓  observationStatus=observed
 *   commit             ✗  newCommits=[], headCommit===baseCommit
 *   push               ✗  pushedRefs=[]
 *   emit receipt       ✓  present on Phantom Execution.result + heartbeat result_json
 *   evaluate           ✓  not_delivered / uncommitted_only
 *   mint trusted refs  ✓  none (gate must stay shut)
 *   founder approve    ✓  review recorded; issue stays in_review
 *
 * FIRST failed hop for trusted delivery = worker never committed (dirty tree only).
 * #10–12 transport/observe contracts stay GREEN — they carried an honest negative.
 * #19 is FAIL until a smoke produces repository_pushed, not merely run succeeded.
 *
 * Worker-finalization rule (Part 4b): when a delivery spec was attached, this
 * receipt shape must ban heartbeat SUCCEEDED (`repository_delivery_uncommitted`).
 * Mutations below must stay RED if someone weakens the evaluator or the ban.
 */

import { describe, expect, it } from "vitest";
import type { RepositoryDeliverySpec } from "@paperclipai/shared";

import {
  REPOSITORY_DELIVERY_INCOMPLETE_CODE,
  REPOSITORY_UNCOMMITTED_ONLY_CODE,
  evaluateCodingRepositoryDeliverySuccessBan,
  evaluateRepositoryDeliveryReceipt,
  evaluateUncommittedOnlySuccessBan,
} from "../services/repository-delivery.js";

const ATTACHED_SPEC = {
  version: 1,
  repos: [{ name: "paperclip" }],
} as unknown as RepositoryDeliverySpec;

/** Exact shape stored on heartbeat_runs.result_json for a12d9dc9… (delivery fields). */
const VAN241_A12D9DC9_RESULT_JSON = {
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
        headCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
        newCommits: [] as unknown[],
        pushedRefs: [] as unknown[],
        localBranches: ["(HEAD detached at 53ca84fe)"],
        uncommittedFiles: 5,
        workingTreeDirty: true,
        observationStatus: "observed",
        observationFailureReason: null,
      },
    ],
  },
} as const;

describe("VAN-241 a12d9dc9 production fixture — uncommitted_only blocks Done", () => {
  it("evaluates to not_delivered / uncommitted_only (no trusted refs)", () => {
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: VAN241_A12D9DC9_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("not_delivered");
    expect(evaluation).toMatchObject({ reason: "uncommitted_only" });
    expect(evaluation.refs).toEqual([]);
    expect(evaluation.refs.some((r) => r.refType === "repository_pushed")).toBe(false);
    expect(evaluation.refs.some((r) => r.refType === "commit_created")).toBe(false);
  });

  it("bans SUCCEEDED for this production shape (required repository_pushed unmet)", () => {
    const ban = evaluateUncommittedOnlySuccessBan({
      spec: ATTACHED_SPEC,
      resultJson: VAN241_A12D9DC9_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(ban.ban).toBe(true);
    if (!ban.ban) throw new Error("expected ban");
    expect(ban.code).toBe(REPOSITORY_UNCOMMITTED_ONLY_CODE);
    expect(ban.reason).toBe("uncommitted_only");
    expect(ban.message).toMatch(/dirty working tree/i);
  });

  it("MUTATION: clearing dirty flags without commits becomes no_work_observed (narrow helper lifts; required-outcome still bans)", () => {
    const mutated = structuredClone(VAN241_A12D9DC9_RESULT_JSON) as {
      repositoryDeliveryReceipt: {
        repos: Array<{ workingTreeDirty: boolean; uncommittedFiles: number }>;
      };
    };
    mutated.repositoryDeliveryReceipt.repos[0].workingTreeDirty = false;
    mutated.repositoryDeliveryReceipt.repos[0].uncommittedFiles = 0;
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: mutated as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("not_delivered");
    expect(evaluation).toMatchObject({ reason: "no_work_observed" });
    expect(
      evaluateUncommittedOnlySuccessBan({
        spec: ATTACHED_SPEC,
        resultJson: mutated as unknown as Record<string, unknown>,
      }).ban,
    ).toBe(false);
    const requiredOutcomeBan = evaluateCodingRepositoryDeliverySuccessBan({
      spec: ATTACHED_SPEC,
      resultJson: mutated as unknown as Record<string, unknown>,
    });
    expect(requiredOutcomeBan.ban).toBe(true);
    if (!requiredOutcomeBan.ban) throw new Error("expected ban");
    expect(requiredOutcomeBan.code).toBe(REPOSITORY_DELIVERY_INCOMPLETE_CODE);
  });

  it("MUTATION: inventing repository_pushed without remote confirmation must not be possible from this receipt", () => {
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: VAN241_A12D9DC9_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).not.toBe("delivered");
  });
});
