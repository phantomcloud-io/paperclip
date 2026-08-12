import { describe, expect, it } from "vitest";
import {
  summarizeHeartbeatRunResultJson,
  buildHeartbeatRunIssueComment,
  mergeHeartbeatRunResultJson,
  sanitizeRunSummaryForIssueComment,
  readTrustedRunReceiptCounts,
  buildRunTranscriptLink,
} from "../services/heartbeat-run-summary.js";

/** Matches the smoke script's `hasFakeTools` check (p0-curl-disposition-local-smoke.mjs). */
const FAKE_TOOLS_RE = /Tool Call:|Tool Response:|<function_calls>/;

describe("summarizeHeartbeatRunResultJson", () => {
  it("truncates text fields and preserves cost aliases", () => {
    const summary = summarizeHeartbeatRunResultJson({
      summary: "a".repeat(600),
      result: "ok",
      message: "done",
      error: "failed",
      total_cost_usd: 1.23,
      cost_usd: 0.45,
      costUsd: 0.67,
      stopReason: "timeout",
      effectiveTimeoutSec: 30,
      timeoutConfigured: true,
      timeoutFired: true,
      nested: { ignored: true },
    });

    expect(summary).toEqual({
      summary: "a".repeat(500),
      result: "ok",
      message: "done",
      error: "failed",
      total_cost_usd: 1.23,
      cost_usd: 0.45,
      costUsd: 0.67,
      stopReason: "timeout",
      effectiveTimeoutSec: 30,
      timeoutConfigured: true,
      timeoutFired: true,
    });
  });

  it("returns null for non-object and irrelevant payloads", () => {
    expect(summarizeHeartbeatRunResultJson(null)).toBeNull();
    expect(summarizeHeartbeatRunResultJson(["nope"] as unknown as Record<string, unknown>)).toBeNull();
    expect(summarizeHeartbeatRunResultJson({ nested: { only: "ignored" } })).toBeNull();
  });
});

describe("buildHeartbeatRunIssueComment", () => {
  it("uses the final summary text for issue comments on successful runs", () => {
    const comment = buildHeartbeatRunIssueComment({
      summary: "## Summary\n\n- fixed deploy config\n- posted issue update",
    });

    expect(comment).toContain("## Summary");
    expect(comment).toContain("- fixed deploy config");
    expect(comment).not.toContain("Run summary");
  });

  it("falls back to result or message when summary is missing", () => {
    expect(buildHeartbeatRunIssueComment({ result: "done" })).toBe("done");
    expect(buildHeartbeatRunIssueComment({ message: "completed" })).toBe("completed");
  });

  it("returns null when there is no usable final text", () => {
    expect(buildHeartbeatRunIssueComment({ costUsd: 1.2 })).toBeNull();
  });
});

describe("mergeHeartbeatRunResultJson", () => {
  it("adds adapter summaries into stored result json for comment posting", () => {
    const merged = mergeHeartbeatRunResultJson(
      { stdout: "raw stdout", stderr: "" },
      "## Summary\n\n1. first thing\n2. second thing",
    );

    expect(merged).toEqual({
      stdout: "raw stdout",
      stderr: "",
      summary: "## Summary\n\n1. first thing\n2. second thing",
    });
    expect(buildHeartbeatRunIssueComment(merged)).toBe("## Summary\n\n1. first thing\n2. second thing");
  });

  it("creates a result payload when only a summary exists", () => {
    expect(mergeHeartbeatRunResultJson(null, "done")).toEqual({ summary: "done" });
  });

  it("does not overwrite an explicit summary already returned by the adapter", () => {
    expect(
      mergeHeartbeatRunResultJson(
        { summary: "adapter result", stdout: "raw stdout" },
        "fallback summary",
      ),
    ).toEqual({
      summary: "adapter result",
      stdout: "raw stdout",
    });
  });
});

describe("readTrustedRunReceiptCounts", () => {
  it("reads counts from a receipts object (llmCalls/mcpCalls aliases)", () => {
    expect(readTrustedRunReceiptCounts({ receipts: { llmCalls: 1, mcpCalls: 0 } })).toEqual({
      llmCallCount: 1,
      mcpCallCount: 0,
      toolActivityCount: null,
      toolBreakdown: null,
    });
  });

  it("reads counts from the legacy phantom_receipt_summary field", () => {
    expect(
      readTrustedRunReceiptCounts({
        phantom_receipt_summary: { llmCallCount: 2, mcpCallCount: 3 },
      }),
    ).toEqual({ llmCallCount: 2, mcpCallCount: 3, toolActivityCount: null, toolBreakdown: null });
  });

  it("returns null when no receipt fields are present", () => {
    expect(readTrustedRunReceiptCounts({ summary: "done" })).toBeNull();
    expect(readTrustedRunReceiptCounts(null)).toBeNull();
  });

  // Receipt-fidelity fixture (VAN-241 run 5e2deef6, 2026-08-10): the legacy
  // summary's broker-only mcpCallCount is 0, but the runtime-native receipts
  // block records 18 real tool events. The honest tool-activity total and the
  // typed breakdown must be read from the native block, not lost.
  it("reads tool activity + typed breakdown from the native receipts block even when a legacy summary supplies llm/mcp", () => {
    expect(
      readTrustedRunReceiptCounts({
        phantom_receipt_summary: { llmCallCount: 1, mcpCallCount: 0 },
        receipts: {
          llmCalls: 1,
          mcpCalls: 0,
          toolEvents: 18,
          toolBreakdown: { commandExecutions: 16, fileChanges: 2, mcpToolCalls: 0, webSearches: 0 },
        },
      }),
    ).toEqual({
      llmCallCount: 1,
      mcpCallCount: 0,
      toolActivityCount: 18,
      toolBreakdown: { commandExecutions: 16, fileChanges: 2, mcpToolCalls: 0, webSearches: 0 },
    });
  });
});

describe("founder receipt line (via sanitizeRunSummaryForIssueComment)", () => {
  const ctx = { runId: "r1", agentId: "a1", issueIdentifier: "VAN-241" };

  it("surfaces real tool activity instead of the broker's 0, and names file changes", () => {
    const body = sanitizeRunSummaryForIssueComment(
      {
        status: "succeeded",
        summary: "Fixed the cache invalidation.",
        phantom_receipt_summary: { llmCallCount: 1, mcpCallCount: 0 },
        receipts: {
          llmCalls: 1,
          mcpCalls: 0,
          toolEvents: 18,
          toolBreakdown: { commandExecutions: 16, fileChanges: 2, mcpToolCalls: 0, webSearches: 0 },
        },
      },
      ctx,
    );
    expect(body).toContain("1 model call and 18 tool calls");
    expect(body).not.toContain("0 tool calls");
    expect(body).toContain("2 file changes");
  });

  it("an explore-only run reads as tool activity with zero file changes (the edit-vs-explore fork, now legible)", () => {
    const body = sanitizeRunSummaryForIssueComment(
      {
        status: "succeeded",
        summary: "I investigated and found the bug.",
        receipts: {
          llmCalls: 1,
          mcpCalls: 0,
          toolEvents: 3,
          toolBreakdown: { commandExecutions: 3, fileChanges: 0, mcpToolCalls: 0, webSearches: 0 },
        },
      },
      ctx,
    );
    expect(body).toContain("3 tool calls");
    expect(body).toContain("No file changes.");
  });
});

describe("buildRunTranscriptLink", () => {
  it("derives the issue prefix from the issue identifier", () => {
    expect(
      buildRunTranscriptLink({
        status: "succeeded",
        runId: "run-1",
        agentId: "agent-1",
        issueIdentifier: "PAP-123",
      }),
    ).toBe("/PAP/agents/agent-1/runs/run-1");
  });

  it("falls back to PAP when no issue identifier is available", () => {
    expect(
      buildRunTranscriptLink({ status: "succeeded", runId: "run-1", agentId: "agent-1" }),
    ).toBe("/PAP/agents/agent-1/runs/run-1");
  });
});

describe("sanitizeRunSummaryForIssueComment", () => {
  it("returns null when there is no usable summary/result/message", () => {
    expect(
      sanitizeRunSummaryForIssueComment(
        { costUsd: 1.2 },
        { status: "succeeded", runId: "run-1", agentId: "agent-1" },
      ),
    ).toBeNull();
  });

  it("never lets <function_calls> or Tool Call:/Tool Response: markers reach the posted body", () => {
    const comment = sanitizeRunSummaryForIssueComment(
      {
        summary:
          "<function_calls>\n<invoke name=\"bash\">\n<parameter name=\"command\">curl https://example.com</parameter>\n</invoke>\n</function_calls>\n\nTool Call: bash\ncommand: curl https://example.com\nTool Response: <html>ok</html>\n\nDone, task complete.",
        receipts: { llmCalls: 1, mcpCalls: 0 },
      },
      { status: "succeeded", runId: "run-1", agentId: "agent-1", issueIdentifier: "PAP-1295" },
    );

    expect(comment).not.toBeNull();
    expect(FAKE_TOOLS_RE.test(comment ?? "")).toBe(false);
  });

  it("builds a clean <=3-line founder section plus an expandable technical section for a PHA-1295-class payload", () => {
    const comment = sanitizeRunSummaryForIssueComment(
      {
        summary: [
          "Tool Call: bash",
          "command: curl -s https://example.com",
          "Tool Response:",
          "<html><body>ok</body></html>",
          "Tool Call: bash",
          "command: echo done",
          "Tool Response:",
          "done",
        ].join("\n"),
        receipts: { llmCalls: 1, mcpCalls: 0 },
      },
      { status: "succeeded", runId: "run-42", agentId: "agent-7", issueIdentifier: "PAP-1295" },
    );

    expect(comment).not.toBeNull();
    const body = comment as string;
    expect(FAKE_TOOLS_RE.test(body)).toBe(false);

    // Founder-facing section (above the collapsible details) is short and
    // plain-language, with a link to the full transcript. The "## Run
    // summary" heading is a title, not a content line, so it is excluded
    // from the <=3-line plain-language completion check.
    const founderSection = body.split("<details>")[0].trim();
    const founderLines = founderSection
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"));
    expect(founderLines.length).toBeLessThanOrEqual(3);
    expect(founderSection).toContain("finished successfully");
    expect(founderSection).toContain("/PAP/agents/agent-7/runs/run-42");

    // Technical details are present and expandable, and reflect the trusted
    // receipt counts rather than the raw model transcript.
    expect(body).toContain("<details>");
    expect(body).toContain("<summary>Technical details</summary>");
    expect(body).toContain("</details>");
    expect(body).toContain("1 LLM call(s), 0 MCP call(s)");
    expect(body).not.toContain("curl -s https://example.com");
  });

  it("preserves legitimate prose in a separate paragraph from a stripped tool block", () => {
    const comment = sanitizeRunSummaryForIssueComment(
      {
        summary:
          "I fixed the deploy config and verified it locally.\n\nTool Call: bash\ncommand: pnpm build\nTool Response: build ok",
        receipts: { llmCalls: 2, mcpCalls: 1 },
      },
      { status: "succeeded", runId: "run-9", agentId: "agent-2" },
    );

    expect(comment).not.toBeNull();
    const body = comment as string;
    expect(FAKE_TOOLS_RE.test(body)).toBe(false);
    expect(body).toContain("I fixed the deploy config and verified it locally.");
    expect(body).not.toContain("pnpm build");
  });

  it("labels non-succeeded statuses in plain language", () => {
    const comment = sanitizeRunSummaryForIssueComment(
      { summary: "hit an error" },
      { status: "failed", runId: "run-3", agentId: "agent-4" },
    );
    expect(comment).toContain("did not finish successfully");
  });
});
