/**
 * Return briefings — P2b slice 1 (founder GO 2026-08-09).
 *
 * NON-NEGOTIABLE (founder): the briefing is generated from the
 * CommitmentRecord and its trusted linked receipts, NEVER reconstructed from
 * chat history. Chat provides conversational context; it is not the source
 * of truth about whether the worker succeeded, failed, was blocked, made a
 * commit, or needs approval.
 *
 * Slice 1 is deterministic on purpose: greeting lines and the facilitator's
 * receipts block are composed from typed record fields with tier-aware
 * language (a worker's own report is "reported", never asserted as fact).
 * No model call sits between the receipts and what the founder is told.
 */
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import {
  agents,
  commitmentRecords,
  issues,
  type CommitmentEvidenceRef,
  type Db,
} from "@paperclipai/db";
import { commitmentRecordService } from "./commitment-records.js";
import { deriveWorkSubject } from "./work-subject.js";
import { logger } from "../middleware/logger.js";

export type ReturnBrief = {
  recordId: string;
  kind: string;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  /** Short spoken subject derived from the linked work — what Proxy SAYS.
   * The raw title never reaches speech (founder contract, P2b slice 2). */
  subject: string;
  executorName: string | null;
  completionState: string;
  deliveryState: string;
  /** Worker-claimed outcome labels (tier unverified_worker_claim). */
  reportedLabels: string[];
  /** Blocker labels (tier blocker). */
  blockerLabels: string[];
  /** Platform-fact labels (tier verified_result). */
  verifiedLabels: string[];
};

const LABEL_MAX = 220;
const GREETING_LABEL_MAX = 90;
const TITLE_MAX = 160;

/**
 * Render-time hardening (review should-fix 2): everything printed into the
 * greeting or the system prompt is stripped of platform markers, control
 * characters, and newlines, and capped — regardless of source. Today's
 * sources are our own strings and roster names; this holds when they widen.
 */
export function cleanForRender(raw: string | null | undefined, maxChars: number): string | null {
  const text = raw
    ?.replace(/%%[A-Z_/]+%%/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // Backend names never reach a founder-facing surface. Worker-authored
    // evidence (run summaries, blocker comments) legitimately names internal
    // env vars and systems; Proxy re-speaks them in product vocabulary.
    .replace(/\bPAPERCLIP_\*?[A-Z_*]*/g, "workspace")
    .replace(/\bpaperclip\b/gi, "workspace")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.slice(0, maxChars);
}

function labelOf(ref: CommitmentEvidenceRef): string | null {
  return cleanForRender(ref.label, LABEL_MAX);
}

/** Records whose completion finished but whose story the founder hasn't heard. */
export async function loadReturnBriefs(
  db: Db,
  input: { companyId: string; deliveryStates?: readonly string[]; limit?: number },
): Promise<ReturnBrief[]> {
  try {
    const rows = await db
      .select({
        record: commitmentRecords,
        issueIdentifier: issues.identifier,
        issueTitle: issues.title,
        executorName: agents.name,
      })
      .from(commitmentRecords)
      .leftJoin(issues, eq(issues.id, commitmentRecords.issueId))
      .leftJoin(agents, eq(agents.id, commitmentRecords.executorAgentId))
      .where(
        and(
          eq(commitmentRecords.companyId, input.companyId),
          inArray(commitmentRecords.completionState, ["work_completed", "blocked"]),
          inArray(
            commitmentRecords.deliveryState,
            (input.deliveryStates ?? ["delivery_pending"]) as string[],
          ),
        ),
      )
      .orderBy(desc(commitmentRecords.updatedAt))
      .limit(input.limit ?? 3);

    return rows.map(({ record, issueIdentifier, issueTitle, executorName }) => {
      const evidence = (record.evidence ?? []) as CommitmentEvidenceRef[];
      const byTier = (tier: string) =>
        evidence
          .filter((ref) => ref.tier === tier)
          .map(labelOf)
          .filter((label): label is string => Boolean(label));
      return {
        recordId: record.id,
        kind: record.kind,
        issueId: record.issueId,
        issueIdentifier: issueIdentifier ?? null,
        issueTitle: issueTitle ?? null,
        subject: deriveWorkSubject(issueTitle ?? null, issueIdentifier ?? null),
        executorName: executorName ?? null,
        completionState: record.completionState,
        deliveryState: record.deliveryState,
        reportedLabels: byTier("unverified_worker_claim"),
        blockerLabels: byTier("blocker"),
        verifiedLabels: byTier("verified_result"),
      };
    });
  } catch (error) {
    logger.warn({ err: error }, "return brief load failed");
    return [];
  }
}

/**
 * The greeting's "while you were away" line, from receipts only. Tier
 * doctrine in the copy itself: worker output is REPORTED, blockers are
 * surfaced, nothing is asserted beyond the platform facts.
 */
export function renderReturnBriefGreetingLine(brief: ReturnBrief): string {
  const who = cleanForRender(brief.executorName, 60) ?? "The assigned worker";
  // Founder contract: the title is a subject label, never speech. Speak the
  // derived subject; keep the identifier as a short precise handle.
  const subject =
    cleanForRender(brief.subject, 80) ??
    deriveWorkSubject(brief.issueTitle, brief.issueIdentifier);
  const identifier = cleanForRender(brief.issueIdentifier, 20);
  const what =
    identifier && !subject.includes(identifier) ? `${subject} (${identifier})` : subject;
  // Tier doctrine in the verb itself: work_completed is stamped from the
  // worker's own run output, so completion is REPORTED, never asserted.
  const finished =
    brief.completionState === "blocked"
      ? `${who} hit a blocker on ${what}.`
      : `${who} reports finishing ${what}.`;
  const blockerLabel = cleanForRender(brief.blockerLabels[0], GREETING_LABEL_MAX);
  const blocker = blockerLabel ? ` One blocker was reported: ${blockerLabel}.` : "";
  return `${finished}${blocker} Ask me what happened for the details.`;
}

/**
 * The facilitator's receipts block: durable truth the model may speak from
 * when the founder asks what happened. Injected only when briefs exist, so
 * existing prompts stay byte-identical.
 */
export function renderCommitmentBriefingMarkdown(briefs: readonly ReturnBrief[]): string | undefined {
  if (!briefs.length) return undefined;
  const lines: string[] = [
    "Recent delegated work results (durable receipts, the ONLY source of truth for what happened; never invent beyond these):",
  ];
  for (const brief of briefs) {
    const cleanTitle = cleanForRender(brief.issueTitle, TITLE_MAX);
    const title = cleanTitle
      ? `"${cleanTitle}"${brief.issueIdentifier ? ` (${cleanForRender(brief.issueIdentifier, 20)})` : ""}`
      : "(untitled work)";
    lines.push(
      `- ${title}: ${brief.completionState === "blocked" ? "BLOCKED" : "reported complete by the worker (unverified)"}, worked by ${cleanForRender(brief.executorName, 60) ?? "an assigned worker"}.`,
    );
    // Labels are re-cleaned here, not just at load: renderers must be safe
    // against any caller-constructed brief (review should-fix 2).
    const clean = (labels: readonly string[]) =>
      labels
        .slice(0, 3)
        .map((label) => cleanForRender(label, LABEL_MAX))
        .filter((label): label is string => Boolean(label));
    for (const label of clean(brief.verifiedLabels)) {
      lines.push(`  - Platform fact: ${label}`);
    }
    for (const label of clean(brief.reportedLabels)) {
      lines.push(`  - Worker REPORTED (unverified; say "reported", never assert): ${label}`);
    }
    for (const label of clean(brief.blockerLabels)) {
      lines.push(`  - Blocker: ${label}`);
    }
  }
  lines.push(
    "When asked what happened, answer from these receipts at their stated trust level. If a detail is not here, say it is on the task rather than guessing.",
  );
  return lines.join("\n");
}

/** Presented in a greeting = delivered; the receipt is the greeting message. */
export async function markBriefsDelivered(
  db: Db,
  briefs: readonly ReturnBrief[],
  greetingMessageId: string,
): Promise<void> {
  const svc = commitmentRecordService(db);
  for (const brief of briefs) {
    try {
      await svc.transitionDelivery(brief.recordId, "delivered", {
        refType: "room_message",
        refId: greetingMessageId,
      });
    } catch (error) {
      logger.warn({ err: error, recordId: brief.recordId }, "brief delivery transition failed");
    }
  }
}
