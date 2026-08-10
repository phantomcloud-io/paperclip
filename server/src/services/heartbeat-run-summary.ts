export const HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS = 500;
export const HEARTBEAT_RUN_RESULT_OUTPUT_MAX_CHARS = 4_096;
export const HEARTBEAT_RUN_SAFE_RESULT_JSON_MAX_BYTES = 64 * 1024;

function truncateSummaryText(value: unknown, maxLength = HEARTBEAT_RUN_RESULT_SUMMARY_MAX_CHARS) {
  if (typeof value !== "string") return null;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function readNumericField(record: Record<string, unknown>, key: string) {
  return key in record ? record[key] ?? null : undefined;
}

function readCommentText(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function mergeHeartbeatRunResultJson(
  resultJson: Record<string, unknown> | null | undefined,
  summary: string | null | undefined,
): Record<string, unknown> | null {
  const normalizedSummary = readCommentText(summary);
  const baseResult =
    resultJson && typeof resultJson === "object" && !Array.isArray(resultJson)
      ? resultJson
      : null;

  if (!baseResult) {
    return normalizedSummary ? { summary: normalizedSummary } : null;
  }

  if (!normalizedSummary) {
    return baseResult;
  }

  if (readCommentText(baseResult.summary)) {
    return baseResult;
  }

  return {
    ...baseResult,
    summary: normalizedSummary,
  };
}

export function summarizeHeartbeatRunResultJson(
  resultJson: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) {
    return null;
  }

  const summary: Record<string, unknown> = {};
  const textFields = ["summary", "result", "message", "error"] as const;
  for (const key of textFields) {
    const value = truncateSummaryText(resultJson[key]);
    if (value !== null) {
      summary[key] = value;
    }
  }

  const numericFieldAliases = ["total_cost_usd", "cost_usd", "costUsd"] as const;
  for (const key of numericFieldAliases) {
    const value = readNumericField(resultJson, key);
    if (value !== undefined && value !== null) {
      summary[key] = value;
    }
  }

  for (const key of ["stopReason", "timeoutSource"] as const) {
    const value = readCommentText(resultJson[key]);
    if (value !== null) {
      summary[key] = value;
    }
  }

  for (const key of ["effectiveTimeoutSec", "effectiveTimeoutMs"] as const) {
    const value = readNumericField(resultJson, key);
    if (value !== undefined && value !== null) {
      summary[key] = value;
    }
  }

  for (const key of ["timeoutConfigured", "timeoutFired"] as const) {
    if (typeof resultJson[key] === "boolean") {
      summary[key] = resultJson[key];
    }
  }

  return Object.keys(summary).length > 0 ? summary : null;
}

export function buildHeartbeatRunIssueComment(
  resultJson: Record<string, unknown> | null | undefined,
): string | null {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) {
    return null;
  }

  return (
    readCommentText(resultJson.summary)
    ?? readCommentText(resultJson.result)
    ?? readCommentText(resultJson.message)
    ?? null
  );
}

// --- Run summary hygiene (P0.6c) -------------------------------------------
//
// Principle: model `summary`/`result`/`message` text is untrusted adapter
// output. Receipts (LLM/MCP call counts), run status, and the run id/link are
// trusted because they come from the disposition/run pipeline, not from
// model prose. `sanitizeRunSummaryForIssueComment` never posts raw model text
// as the comment body; it builds the founder-facing body from trusted fields
// and only ever surfaces model text (if any) inside a collapsed, clearly
// labeled "unverified" section, with fake tool-call transcripts stripped out.

export type HeartbeatRunOutcomeStatus = "succeeded" | "failed" | "cancelled" | "timed_out";

export interface HeartbeatRunSummaryCommentContext {
  status: HeartbeatRunOutcomeStatus | string;
  runId: string;
  agentId: string;
  issueIdentifier?: string | null;
}

export interface HeartbeatRunReceiptCounts {
  llmCallCount: number | null;
  /** Brokered-MCP calls only (the platform-authoritative counter). For
   * runtimes whose tools bypass the MCP broker (Codex native shell/file/web),
   * this is legitimately 0 even when the worker did substantial work — so it
   * must NOT be the number surfaced as "tool calls". */
  mcpCallCount: number | null;
  /** Total runtime-native tool activity (receipt-fidelity, 2026-08-10): the
   * honest "did the worker do things" count, sourced from the runtime's own
   * typed events, not the broker. This is what the founder-facing line uses. */
  toolActivityCount: number | null;
  /** Typed breakdown when the runtime classified its events — lets a briefing
   * distinguish inspection from mutation from delivery. */
  toolBreakdown: HeartbeatRunToolBreakdown | null;
}

export interface HeartbeatRunToolBreakdown {
  commandExecutions: number | null;
  fileChanges: number | null;
  mcpToolCalls: number | null;
  webSearches: number | null;
}

/** Matches the smoke script's `hasFakeTools` check (p0-curl-disposition-local-smoke.mjs). */
const UNTRUSTED_TOOL_MARKERS_RE = /Tool Call:|Tool Response:|<function_calls>/;

const FUNCTION_CALLS_BLOCK_RE = /<function_calls\b[^>]*>[\s\S]*?<\/function_calls\s*>/gi;
const FUNCTION_RESULTS_BLOCK_RE = /<function_results\b[^>]*>[\s\S]*?<\/function_results\s*>/gi;
const TOOL_TRANSCRIPT_LINE_RE = /^\s*Tool (?:Call|Response):/i;

function paragraphContainsUntrustedToolTranscript(paragraph: string) {
  return paragraph
    .split(/\r?\n/)
    .some((line) => TOOL_TRANSCRIPT_LINE_RE.test(line) || /<function_calls\b/i.test(line));
}

/**
 * Strips `<function_calls>…</function_calls>` XML and `Tool Call:` /
 * `Tool Response:` transcript blocks out of untrusted model text. These
 * blocks are not backed by run events at this call site (the issue-comment
 * builder does not currently consult `heartbeat_run_events`), so they are
 * always treated as unverified adapter junk and removed rather than trusted.
 * See P0.6b for the companion effort that grounds receipt counts in real
 * run events/receipts.
 */
function stripUntrustedToolTranscript(rawText: string): string {
  const withoutXmlBlocks = rawText
    .replace(FUNCTION_CALLS_BLOCK_RE, "")
    .replace(FUNCTION_RESULTS_BLOCK_RE, "");

  const cleanedParagraphs = withoutXmlBlocks
    .split(/\n{2,}/)
    .filter((paragraph) => !paragraphContainsUntrustedToolTranscript(paragraph));

  return cleanedParagraphs.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Reads trusted MCP/LLM receipt counts out of resultJson, mirroring the
 * field precedence used by the P0 disposition smoke script's
 * `receiptSummary()` helper so this stays aligned with how receipts get
 * surfaced today (`phantom_receipt_summary` / `receiptSummary` legacy
 * aliases, falling back to a `receipts` object).
 */
export function readTrustedRunReceiptCounts(
  resultJson: Record<string, unknown> | null | undefined,
): HeartbeatRunReceiptCounts | null {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) {
    return null;
  }

  // Tool activity + typed breakdown live only on the runtime-native `receipts`
  // block (the shim's projection), never on the broker-authoritative
  // phantom_receipt_summary. Read them regardless of which block supplies the
  // llm/mcp counts, so Codex-native execution is not surfaced as zero.
  const nativeReceipts =
    resultJson.receipts && typeof resultJson.receipts === "object" && !Array.isArray(resultJson.receipts)
      ? (resultJson.receipts as Record<string, unknown>)
      : null;
  const toolActivityCount = nativeReceipts
    ? readReceiptCount(nativeReceipts, ["toolEvents", "toolActivityCount"])
    : null;
  const toolBreakdown = readToolBreakdown(nativeReceipts);

  const legacy = resultJson.phantom_receipt_summary ?? resultJson.receiptSummary;
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    const legacyRecord = legacy as Record<string, unknown>;
    return {
      llmCallCount: readReceiptCount(legacyRecord, ["llmCallCount", "llmCalls"]),
      mcpCallCount: readReceiptCount(legacyRecord, ["mcpCallCount", "mcpCalls"]),
      toolActivityCount,
      toolBreakdown,
    };
  }

  if (nativeReceipts) {
    return {
      llmCallCount: readReceiptCount(nativeReceipts, ["llmCalls", "llmCallCount"]),
      mcpCallCount: readReceiptCount(nativeReceipts, ["mcpCalls", "mcpCallCount"]),
      toolActivityCount,
      toolBreakdown,
    };
  }

  return null;
}

function readToolBreakdown(
  receipts: Record<string, unknown> | null,
): HeartbeatRunToolBreakdown | null {
  if (!receipts) return null;
  const raw = receipts.toolBreakdown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return {
    commandExecutions: readReceiptCount(record, ["commandExecutions"]),
    fileChanges: readReceiptCount(record, ["fileChanges"]),
    mcpToolCalls: readReceiptCount(record, ["mcpToolCalls"]),
    webSearches: readReceiptCount(record, ["webSearches"]),
  };
}

function readReceiptCount(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

/** Same prefix derivation as `issueUiLink`/`runUiLink` elsewhere in this service. */
export function buildRunTranscriptLink(context: HeartbeatRunSummaryCommentContext): string {
  const prefix = context.issueIdentifier?.split("-")[0] || "PAP";
  return `/${prefix}/agents/${context.agentId}/runs/${context.runId}`;
}

const FOUNDER_STATUS_LINE: Record<string, string> = {
  succeeded: "This run finished successfully.",
  failed: "This run did not finish successfully.",
  cancelled: "This run was cancelled.",
  timed_out: "This run timed out before finishing.",
};

function founderStatusLine(status: string): string {
  return FOUNDER_STATUS_LINE[status] ?? `This run ended with status \`${status}\`.`;
}

function founderReceiptLine(receipts: HeartbeatRunReceiptCounts | null): string | null {
  if (!receipts) return null;
  const parts: string[] = [];
  if (receipts.llmCallCount !== null) {
    parts.push(`${receipts.llmCallCount} model call${receipts.llmCallCount === 1 ? "" : "s"}`);
  }
  // Prefer the honest runtime-native tool-activity total over the broker-only
  // mcpCallCount (which is legitimately 0 for Codex even when the worker ran
  // real tools). Only fall back to the broker count when no native total
  // exists (non-shim runtimes whose activity IS the broker).
  const toolCount =
    receipts.toolActivityCount !== null ? receipts.toolActivityCount : receipts.mcpCallCount;
  if (toolCount !== null) {
    parts.push(`${toolCount} tool call${toolCount === 1 ? "" : "s"}`);
  }
  if (parts.length === 0) return null;
  let line = `It made ${parts.join(" and ")}.`;
  // When the runtime classified its tools, name the mutation-relevant detail
  // so "did the worker actually change anything?" is legible at a glance.
  const b = receipts.toolBreakdown;
  if (b && b.fileChanges !== null) {
    line +=
      b.fileChanges > 0
        ? ` (${b.fileChanges} file change${b.fileChanges === 1 ? "" : "s"}.)`
        : " (No file changes.)";
  }
  return line;
}

/**
 * Builds the founder-facing issue comment body for a finished heartbeat run.
 *
 * Never posts raw model `summary`/`result`/`message` text as the comment
 * body. The visible (non-collapsed) portion is always built from trusted
 * fields only: run status, receipt counts (when available), and a link to
 * the full run transcript. If the adapter returned a usable summary, a
 * sanitized excerpt (fake tool-call transcripts stripped) is included inside
 * a collapsed `<details>` section, clearly labeled as unverified model
 * output — never as a `bash` code fence, since that text was never a
 * verified run-log command.
 *
 * Returns null when the adapter provided no usable summary/result/message at
 * all, preserving the existing no-comment behavior for those runs.
 */
export function sanitizeRunSummaryForIssueComment(
  resultJson: Record<string, unknown> | null | undefined,
  context: HeartbeatRunSummaryCommentContext,
): string | null {
  const rawSummary = buildHeartbeatRunIssueComment(resultJson);
  if (rawSummary === null) return null;

  const receipts = readTrustedRunReceiptCounts(resultJson);
  const transcriptLink = buildRunTranscriptLink(context);

  const founderLines = [founderStatusLine(context.status)];
  const receiptLine = founderReceiptLine(receipts);
  if (receiptLine) founderLines.push(receiptLine);
  founderLines.push(`[View the full run transcript](${transcriptLink}).`);

  let sanitizedExcerpt = stripUntrustedToolTranscript(rawSummary);
  // Defense in depth: never let untrusted tool markers reach the posted
  // comment, even if a future edit to the paragraph stripper above misses a
  // shape the smoke script's regex still catches.
  if (UNTRUSTED_TOOL_MARKERS_RE.test(sanitizedExcerpt)) {
    sanitizedExcerpt = "";
  }

  const receiptsDetailLine = receipts
    ? `- Receipts: ${receipts.llmCallCount ?? "unreported"} LLM call(s), ${receipts.mcpCallCount ?? "unreported"} MCP call(s)`
    : "- Receipts: not reported for this run";

  const detailLines = [
    "<details>",
    "<summary>Technical details</summary>",
    "",
    `- Run: \`${context.runId}\``,
    `- Status: \`${context.status}\``,
    receiptsDetailLine,
  ];

  if (sanitizedExcerpt) {
    detailLines.push(
      "",
      "Model-reported summary (unverified — not backed by run receipts or events):",
      "",
      ...sanitizedExcerpt.split("\n").map((line) => `> ${line}`),
    );
  } else {
    detailLines.push(
      "",
      "_The model's run summary contained unverified tool-call transcript text and was omitted._",
    );
  }

  detailLines.push("", "</details>");

  return ["## Run summary", "", ...founderLines, "", ...detailLines].join("\n");
}
