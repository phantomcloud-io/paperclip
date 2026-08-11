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
