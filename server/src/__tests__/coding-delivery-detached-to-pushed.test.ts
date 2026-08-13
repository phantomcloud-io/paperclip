/**
 * Standing contract — coding delivery receipt shape that opens the gate.
 *
 * First Verified External Outcome specialization (coding → `repository_pushed`).
 * Not a claim that Git is the universal completion model — see
 * `packages/shared/src/types/verified-outcome.ts`.
 *
 * WHY: Agent real-git contracts in
 * `agent/internal/repodelivery/coding_delivery_realgit_test.go` prove Materialize's
 * detached HEAD → branch → commit → push → Observe emits PushedRefs. This suite
 * pins the Paperclip side: that receipt shape must evaluate to `delivered` with
 * `repository_pushed` so Part 4b / the approve gate agree with Phantom observation.
 *
 * Does not run git. Does not invent a Paperclip push path. Mutation: empty
 * pushedRefs or filesChanged=0 must NOT open the gate.
 */

import { describe, expect, it } from "vitest";

import { evidenceSatisfiesVerifiedOutcomePolicy } from "@paperclipai/shared";

import { evaluateRepositoryDeliveryReceipt } from "../services/repository-delivery.js";

const BASE = "53ca84fed6960d05df8dc3ad79ff502107db371c";
const DELIVERED = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** Shape Observe emits after the canonical coding recipe (detached → branch → push). */
const CODING_DELIVERY_RESULT_JSON = {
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
        resolvedCommit: BASE,
      },
    ],
  },
  repositoryDeliveryReceipt: {
    version: 1,
    repos: [
      {
        url: "https://github.com/PhantomOrganization/paperclip",
        name: "paperclip",
        baseCommit: BASE,
        headCommit: DELIVERED,
        newCommits: [
          {
            sha: DELIVERED,
            subject: "fix(ui): refresh org after agent creation",
            authorName: "Shirley Nguyen",
            authorEmail: "shirley-nguyen+coding-delivery@agents.proxy.local",
            committedAt: "2026-08-12T23:36:00Z",
            filesChanged: 1,
          },
        ],
        pushedRefs: [
          {
            remote: "https://github.com/PhantomOrganization/paperclip",
            ref: "refs/heads/fix/org-refresh-after-agent-creation",
            commit: DELIVERED,
            previousCommit: BASE,
            verifiedBy: "ls-remote",
          },
        ],
        localBranches: ["fix/org-refresh-after-agent-creation"],
        uncommittedFiles: 0,
        workingTreeDirty: false,
        observationStatus: "observed",
        observationFailureReason: null,
      },
    ],
  },
} as const;

describe("coding delivery — detached materialize recipe → repository_pushed", () => {
  it("evaluates to delivered with repository_pushed + commit_created", () => {
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: CODING_DELIVERY_RESULT_JSON as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("delivered");
    expect(evaluation.refs.some((r) => r.refType === "repository_pushed")).toBe(true);
    expect(evaluation.refs.some((r) => r.refType === "commit_created")).toBe(true);
    // Same evidence bus the accept path uses (VerifiedOutcome completion policy).
    expect(
      evidenceSatisfiesVerifiedOutcomePolicy(
        evaluation.refs.map((r) => ({ refType: r.refType, tier: "verified_result", refId: r.refId })),
      ),
    ).toBe(true);
  });

  it("MUTATION: dropping pushedRefs closes the gate (committed_not_pushed)", () => {
    const mutated = structuredClone(CODING_DELIVERY_RESULT_JSON) as {
      repositoryDeliveryReceipt: { repos: Array<{ pushedRefs: unknown[] }> };
    };
    mutated.repositoryDeliveryReceipt.repos[0].pushedRefs = [];
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: mutated as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("committed_not_pushed");
    expect(evaluation.refs.some((r) => r.refType === "repository_pushed")).toBe(false);
  });

  it("MUTATION: empty commit (filesChanged=0) is not delivery even if pushed", () => {
    const mutated = structuredClone(CODING_DELIVERY_RESULT_JSON) as {
      repositoryDeliveryReceipt: {
        repos: Array<{
          newCommits: Array<{ filesChanged: number }>;
        }>;
      };
    };
    mutated.repositoryDeliveryReceipt.repos[0].newCommits[0].filesChanged = 0;
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: mutated as unknown as Record<string, unknown>,
    });
    expect(evaluation.status).toBe("not_delivered");
    expect(evaluation).toMatchObject({ reason: "no_file_changes" });
  });
});
