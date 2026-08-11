import { describe, expect, it } from "vitest";
import {
  mergeHeartbeatRunResultJson,
  readTrustedRunReceiptCounts,
  sanitizeRunSummaryForIssueComment,
} from "../services/heartbeat-run-summary.js";
import {
  buildHeartbeatRunStopMetadata,
  mergeHeartbeatRunStopMetadata,
} from "../services/heartbeat-stop-metadata.js";
import { parseObject } from "../adapters/utils.js";
import { evaluateRepositoryDeliveryReceipt } from "../services/repository-delivery.js";
import { parseRepositoryDeliveryReceipt } from "@paperclipai/shared";

/**
 * Cross-repo seam test for the Phantom -> Paperclip receipt projection.
 *
 * The bug this pins (VAN-241, heartbeat run 1cde086a, 2026-08-11): the worker
 * ran 12 shell commands and edited 1 file, and Phantom's own Execution.result
 * recorded exactly that. What reached this side was
 * `{ llmCalls: 1, mcpCalls: 13, mcpErrorCount: 0, mcpSuccessCount: 0 }` — the
 * shim's typed detail (shimVersion, toolEvents, toolBreakdown, mcpCallsReason)
 * dropped, and its 13 tool events relabelled as 13 "MCP calls" even though the
 * shim honestly reported zero. The relabel happened in Phantom's front-door
 * projection (mergePublicReceiptCounts synthesized mcpCalls from toolEvents)
 * and the loss in its receipts whitelist. Both are fixed upstream.
 *
 * `PHANTOM_ADAPTER_RESULT_JSON` below is the resultJson the Phantom facade
 * adapter (@phantomagent/adapter-core buildResultJson) now hands Paperclip for
 * that run. This test proves that shape survives Paperclip's real storage-path
 * merge chain unedited and reaches the founder-facing receipt line.
 *
 * If this test starts failing, check whether the adapter's emitted shape
 * changed before changing the assertions — this fixture is a contract with the
 * integrations repo, not a local convenience.
 */
const PHANTOM_ADAPTER_RESULT_JSON: Record<string, unknown> = {
  run_id: "cmsozgz5x00474w01bf6xp10s",
  status: "SUCCEEDED",
  summary: "Reconciled the identity lane.",
  receipts: {
    llmCalls: 1,
    mcpCalls: 0,
    mcpSuccessCount: 0,
    mcpErrorCount: 0,
    toolEvents: 13,
    mcpCallsReason: "no_mcp_tool_events_in_stream",
    toolBreakdown: { fileChanges: 1, commandExecutions: 12 },
  },
  shimVersion: "6232f455b99e43d98d27adff8c29f837132e8fa6",
  repositoryMaterialization: {
    version: 1,
    allMaterialized: true,
    repos: [
      {
        name: "paperclip",
        path: "/opt/_work/workspace/paperclip",
        resolvedCommit: "53ca84fe" + "0".repeat(32),
        status: "materialized",
      },
    ],
  },
  executionRuntime: { slug: "codex-agent" },
  // Repo-delivery wire type 3: what the worker OBSERVED after the model exited and before
  // the workspace was deleted. VAN-241's real delivery — commit 1d78e069 pushed to
  // refs/heads/fix/org-refresh-after-agent-creation, parented on the pinned base — which
  // the platform reported as "no shipped work product on the record" because nothing
  // between the workspace and this line had a field to put it in.
  repositoryDeliveryReceipt: {
    version: 1,
    repos: [
      {
        name: "paperclip",
        url: "https://github.com/Org/paperclip",
        baseCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
        headCommit: "1d78e06936656b31ec72e2b5230247f02bef6671",
        newCommits: [
          {
            sha: "1d78e06936656b31ec72e2b5230247f02bef6671",
            subject: "fix(ui): refresh org after agent creation",
            authorName: "Shirley Nguyen",
            authorEmail: "dev@phantomagent.io",
            committedAt: "2026-08-11T18:19:01Z",
            filesChanged: 1,
          },
        ],
        workingTreeDirty: false,
        localBranches: ["fix/org-refresh-after-agent-creation"],
        pushedRefs: [
          {
            remote: "https://github.com/Org/paperclip",
            ref: "refs/heads/fix/org-refresh-after-agent-creation",
            commit: "1d78e06936656b31ec72e2b5230247f02bef6671",
            previousCommit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
            verifiedBy: "ls-remote",
          },
        ],
        observationStatus: "observed",
        observationFailureReason: null,
      },
    ],
  },
  // The broker-derived summary the facade attaches whenever billing resolves.
  // Its mcpCallCount is legitimately 0 for Codex-native tool use — it must not
  // be what the founder sees as "tool calls", and it must not shadow the
  // runtime-native block.
  phantom_receipt_summary: { llmCallCount: 1, mcpCallCount: 0 },
  cost_usd: 0.0412,
};

/** The real storage-path merge chain from heartbeat.ts's finalize step. */
function storeAsPaperclipWould(adapterResultJson: Record<string, unknown>): Record<string, unknown> {
  const withFreshness = {
    ...parseObject(adapterResultJson),
    configFreshness: { checkedAt: "2026-08-11T18:18:00.000Z" },
  };
  const withStopMetadata = mergeHeartbeatRunStopMetadata(
    withFreshness,
    buildHeartbeatRunStopMetadata({
      adapterType: "codex_phantom_agent",
      adapterConfig: {},
      outcome: "succeeded",
    }),
  );
  return mergeHeartbeatRunResultJson(withStopMetadata, "Reconciled the identity lane.") ?? {};
}

describe("Phantom receipt fidelity survives into the stored run result", () => {
  const stored = storeAsPaperclipWould(PHANTOM_ADAPTER_RESULT_JSON);

  it("stores the shim's typed receipts block verbatim", () => {
    expect(stored.receipts).toEqual(PHANTOM_ADAPTER_RESULT_JSON.receipts);
  });

  it("stores the shim build id that produced those receipts", () => {
    expect(stored.shimVersion).toBe("6232f455b99e43d98d27adff8c29f837132e8fa6");
  });

  it("does not synthesize mcpCalls from toolEvents anywhere on this side", () => {
    const receipts = stored.receipts as Record<string, unknown>;
    // The exact corruption: 13 tool events stored as mcpCalls: 13.
    expect(receipts.mcpCalls).toBe(0);
    expect(receipts.mcpCalls).not.toBe(receipts.toolEvents);
    expect(receipts.toolEvents).toBe(13);
    expect(receipts.mcpCallsReason).toBe("no_mcp_tool_events_in_stream");
  });

  it("reads the honest tool activity and typed breakdown back out", () => {
    expect(readTrustedRunReceiptCounts(stored)).toEqual({
      llmCallCount: 1,
      // Broker-authoritative and legitimately zero — kept, but not surfaced as
      // the founder's "tool calls".
      mcpCallCount: 0,
      toolActivityCount: 13,
      toolBreakdown: {
        fileChanges: 1,
        commandExecutions: 12,
        mcpToolCalls: null,
        webSearches: null,
      },
    });
  });

  it("renders the file change in the founder-facing receipt line", () => {
    const body = sanitizeRunSummaryForIssueComment(
      { ...stored, status: "succeeded" },
      { runId: "1cde086a", agentId: "a1", issueIdentifier: "VAN-241" },
    );
    expect(body).toContain("1 model call and 13 tool calls");
    expect(body).toContain("1 file change.");
    // The pre-fix reality: the broker's 0 was the whole story.
    expect(body).not.toContain("0 tool calls");
  });
});

describe("old-shim results still work (backward compatibility)", () => {
  // A pre-typed-receipts shim: no shimVersion, no toolEvents, no toolBreakdown.
  const OLD_SHIM_RESULT_JSON: Record<string, unknown> = {
    run_id: "run-old",
    status: "SUCCEEDED",
    summary: "Legacy shim run.",
    receipts: { llmCalls: 2, mcpCalls: 3 },
    executionRuntime: { slug: "codex-agent" },
  };

  const stored = storeAsPaperclipWould(OLD_SHIM_RESULT_JSON);

  it("stores and reads the legacy counts without inventing detail", () => {
    expect(stored.receipts).toEqual({ llmCalls: 2, mcpCalls: 3 });
    expect(readTrustedRunReceiptCounts(stored)).toEqual({
      llmCallCount: 2,
      mcpCallCount: 3,
      toolActivityCount: null,
      toolBreakdown: null,
    });
  });

  it("falls back to the broker count for the founder line, and claims nothing about files", () => {
    const body = sanitizeRunSummaryForIssueComment(
      { ...stored, status: "succeeded" },
      { runId: "run-old", agentId: "a1", issueIdentifier: "VAN-1" },
    );
    expect(body).toContain("2 model calls and 3 tool calls");
    // No breakdown reported means no claim either way — never "No file changes."
    expect(body).not.toContain("file change");
  });

  it("handles a result with no receipts block at all", () => {
    const bare = storeAsPaperclipWould({
      run_id: "run-bare",
      status: "SUCCEEDED",
      summary: "Bare run.",
      receipts: null,
    });
    expect(readTrustedRunReceiptCounts(bare)).toBeNull();
    expect(() =>
      sanitizeRunSummaryForIssueComment(
        { ...bare, status: "succeeded" },
        { runId: "run-bare", agentId: "a1", issueIdentifier: "VAN-1" },
      ),
    ).not.toThrow();
  });
});

/**
 * FINAL HOP of the Phantom -> Paperclip delivery-receipt chain contract.
 *
 * PHANTOM_ADAPTER_RESULT_JSON above is the exact object `@phantomagent/adapter-core`'s
 * buildResultJson hands this side. These tests carry it through Paperclip's REAL storage
 * merge chain and into the REAL delivery evaluator, so the four-repo chain is executable
 * end to end rather than aspirational:
 *
 *   agent    internal/runtimeshim/repodelivery_shim_test.go   (StatusResult wire names)
 *   agent    internal/agent/catalog_execution_result_test.go  (result envelope)
 *   api      src/execute/repository-delivery-receipt.spec.ts  (redaction + front door)
 *   integr.  packages/adapter-core/tests/delivery-receipt-chain.test.ts
 *   paperc.  THIS FILE                                        (storage -> evidence)
 *
 * Three fixed-key allowlists on this path have already silently swallowed receipt data.
 * Each hop is pinned so a fourth cannot be introduced without a red test.
 */
describe("delivery receipt survives storage and produces delivery-qualifying evidence", () => {
  const stored = storeAsPaperclipWould(PHANTOM_ADAPTER_RESULT_JSON);

  it("stores the worker's delivery receipt verbatim", () => {
    expect(stored.repositoryDeliveryReceipt).toEqual(
      PHANTOM_ADAPTER_RESULT_JSON.repositoryDeliveryReceipt,
    );
  });

  it("keeps previousCommit readable on the deciding side", () => {
    // Storage fidelity is not enough: the shared zod schema strips undeclared keys, so
    // this asserts the PARSED view — the hop that was silently dropping it.
    const parsed = parseRepositoryDeliveryReceipt(stored.repositoryDeliveryReceipt);
    expect(parsed?.repos[0].pushedRefs?.[0].previousCommit).toBe(
      "53ca84fed6960d05df8dc3ad79ff502107db371c",
    );
  });

  it("yields a delivery-qualifying evidence ref from the stored resultJson", () => {
    const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
    expect(evaluation.status).toBe("delivered");
    const pushed = evaluation.refs.find((ref) => ref.refType === "repository_pushed");
    expect(pushed).toBeDefined();
    expect(pushed?.refId).toContain("refs/heads/fix/org-refresh-after-agent-creation");
    // repository_pushed at verified_result tier is exactly what hasTrustedDeliveryEvidence
    // scans for, so the founder's "Reviewed" click can finally close the task.
    expect(evaluation.refs.some((ref) => ref.refType === "commit_created")).toBe(true);
  });

  it("does NOT qualify when the commit never reached the remote", () => {
    const receipt = JSON.parse(
      JSON.stringify(PHANTOM_ADAPTER_RESULT_JSON.repositoryDeliveryReceipt),
    ) as { repos: Array<{ pushedRefs: unknown[] }> };
    receipt.repos[0].pushedRefs = [];
    const localOnly = storeAsPaperclipWould({
      ...PHANTOM_ADAPTER_RESULT_JSON,
      repositoryDeliveryReceipt: receipt,
    });
    const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: localOnly });
    expect(evaluation.status).toBe("committed_not_pushed");
    expect(evaluation.refs.some((ref) => ref.refType === "repository_pushed")).toBe(false);
    // And, decisively, none of what it DOES write can open the accept-path gate.
    expect(evaluation.refs.map((ref) => ref.refType)).toEqual(["commit_observed_unpushed"]);
    expect(evaluation.refs[0].label).toContain("local only");
  });

  it("is adapter-agnostic: any adapter that reports the receipt feeds the same evaluator", () => {
    // SCOPED LIMITATION, stated deliberately: the observer this lane ships lives in the
    // Phantom worker, so it covers the *_phantom_agent family only. The local-adapter
    // family (codex_local, claude_local, ...) has NO delivery observation today —
    // packages/adapter-utils/src/git-workspace-sync.ts is inbound workspace transport only
    // (snapshot/clone/fetch/reset/bundle) and reports no push. Those runs will produce no
    // delivery evidence until someone writes an observer for them.
    //
    // The seam is deliberately cheap: the evaluator reads ONLY
    // `resultJson.repositoryDeliveryReceipt`. Any adapter that learns to report that key
    // feeds this same policy with no redesign, as this test proves.
    const fromSomeOtherAdapter = {
      run_id: "local-run-1",
      status: "SUCCEEDED",
      summary: "shipped from a local adapter",
      executionRuntime: { slug: "codex-local" },
      repositoryDeliveryReceipt: PHANTOM_ADAPTER_RESULT_JSON.repositoryDeliveryReceipt,
    };
    const evaluation = evaluateRepositoryDeliveryReceipt({
      resultJson: storeAsPaperclipWould(fromSomeOtherAdapter),
    });
    expect(evaluation.status).toBe("delivered");
  });
});

describe("a run that shipped nothing still stores and evaluates honestly", () => {
  it("produces no delivery evidence for a receipt-less run", () => {
    const stored = storeAsPaperclipWould(OLD_SHIM_RESULT_JSON_FOR_DELIVERY);
    const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
    expect(evaluation).toMatchObject({ status: "not_delivered", reason: "receipt_missing" });
    expect(evaluation.refs).toEqual([]);
  });
});

/** A pre-wire-type-3 shim: no delivery receipt at all. Must not break, must not qualify. */
const OLD_SHIM_RESULT_JSON_FOR_DELIVERY: Record<string, unknown> = {
  run_id: "run-old",
  status: "SUCCEEDED",
  summary: "Legacy shim run.",
  receipts: { llmCalls: 2, mcpCalls: 3 },
  executionRuntime: { slug: "codex-agent" },
};
