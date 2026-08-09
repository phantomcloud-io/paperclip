/**
 * Conversation Leadership — session-open brief.
 * Pure builder (+ thin signal loaders) for store-backed CoS openings.
 *
 * Soul: translate work → meaning → founder. Never lead with internal IDs.
 */
import { and, desc, eq, gte, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { loadReturnBriefs, renderReturnBriefGreetingLine, type ReturnBrief } from "./commitment-briefing.js";
import {
  authUsers,
  issueThreadInteractions,
  issues,
  ownedWorkJobs,
  projects,
} from "@paperclipai/db";
import {
  isWorkingContextFresh,
  readWorkingContext,
} from "./conference-room-working-context.js";

export type SessionOpenWorkRef = {
  issueId: string;
  identifier: string | null;
  title: string;
};

export type SessionOpenChannel = "voice" | "text";

/** Conduct modes — first intro, meaning brief, or short remic after unanswered greet. */
export type GreetingKind = "first_use" | "session_open" | "soft_reopen";

export type SessionOpenBriefSignals = {
  founderDisplayName?: string | null;
  workingContextProjectName?: string | null;
  /** Speakable investigation titles/queries already in flight — never fabricated. */
  openInvestigationTitles?: readonly string[];
  /**
   * Recently finished investigations (store-backed) for honest “while you were away.”
   * Never fabricated.
   */
  recentlyCompletedInvestigationTitles?: readonly string[];
  /**
   * Speakable open task titles from the company board (not plugin/routine noise).
   * Never fabricated.
   */
  openTaskTitles?: readonly string[];
  /** Finished delegated work the founder has not been briefed on (P2b). */
  returnBriefs?: readonly ReturnBrief[];
  /** Durable references behind openTaskTitles: the greeting must be able to
   * say WHICH work it is soliciting continuation of (proxy resumption). */
  openTaskRefs?: readonly SessionOpenWorkRef[];
  /**
   * Real pending-approval count when known.
   * `null` / `undefined` = unknown (omit from copy); never invent a number.
   */
  pendingApprovalsCount?: number | null;
  /** Clock for optional time-of-day greeting; defaults to now. */
  now?: Date;
};

export type SessionOpenBrief = {
  body: string;
  voiceDisposition: "listen";
  greetingKind: GreetingKind;
  /** Greetings are conduct, not transcript — clients hide these bubbles. */
  hideInTranscript: true;
  /** The durable work this greeting solicits continuation of, when it names
   * one. A founder affirmative resolves against THIS, deterministically. */
  referencedWork?: SessionOpenWorkRef;
  /** Return briefs presented in this greeting; the poster marks them delivered. */
  deliveredBriefs?: readonly ReturnBrief[];
  usedSignals: {
    hasName: boolean;
    hasWorkingContext: boolean;
    openInvestigationCount: number;
    recentlyCompletedInvestigationCount: number;
    openTaskCount: number;
    pendingApprovalsCount: number | null;
  };
};

/**
 * Pick greeting mode from client first-use flag + whether the latest room
 * line is still an unanswered session greeting.
 */
export function resolveGreetingKind(input: {
  firstUseIntroDelivered: boolean;
  unansweredGreeting: boolean;
}): GreetingKind {
  if (!input.firstUseIntroDelivered) return "first_use";
  if (input.unansweredGreeting) return "soft_reopen";
  return "session_open";
}

export function isSessionOpenGreetingMessage(
  message:
    | {
        metadata?: Record<string, unknown> | null;
      }
    | null
    | undefined,
): boolean {
  const meta = message?.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  return meta.sessionOpen === true;
}


const FORBIDDEN_USER_FACING = /\b(paperclip|board|issue)\b/i;

/** Ticket / PR / hash IDs — never lead with these in spoken openings. */
const INTERNAL_ID_TOKEN =
  /\b(?:[A-Z]{2,12}-\d+|PR\s*#?\d+|#\d+)\b/gi;

const LEAD_ID_CLAUSE =
  /^(?:unblock|fix|close|reopen|ship|complete|resolve)\s+[A-Z]{2,12}-\d+\s*[:\-—–]\s*/i;

const LOOK_INTO_PREFIX =
  /^(?:please\s+)?(?:look(?:ing)?\s+into|investigate|find\s+out(?:\s+about)?)\s+/i;

const OWNERSHIP_TAIL =
  /\b(?:get\s+back\s+to\s+me|(?:don[''\u2019]?t|do\s+not)\s+create)\b[\s\S]*$/i;

/** First word of a display name when it looks human (not an email). */
export function founderFirstName(displayName: string | null | undefined): string | null {
  const raw = displayName?.trim() ?? "";
  if (!raw || raw.includes("@")) return null;
  const first = raw.split(/\s+/)[0]?.replace(/[^\p{L}\p{M}'-]/gu, "") ?? "";
  if (first.length < 2) return null;
  return first;
}

function timeOfDayGreeting(now: Date): "Morning" | "Afternoon" | "Evening" {
  const hour = now.getHours();
  if (hour < 12) return "Morning";
  if (hour < 17) return "Afternoon";
  return "Evening";
}

function sanitizeSpeakable(text: string, maxLen = 90): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[?!.]+$/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Strip machinery and lead with meaning.
 * Returns a short human concept phrase, or null if nothing safe remains.
 */
export function formatHumanWorkLabel(raw: string): string | null {
  let cleaned = sanitizeSpeakable(raw, 100);
  cleaned = cleaned.replace(LEAD_ID_CLAUSE, "");
  cleaned = cleaned.replace(INTERNAL_ID_TOKEN, " ");
  cleaned = cleaned.replace(LOOK_INTO_PREFIX, "");
  cleaned = cleaned.replace(OWNERSHIP_TAIL, "");
  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/^[:\-—–,]+\s*|\s*[:\-—–,]+$/g, "")
    .replace(/[.\s]+$/g, "")
    .trim();
  cleaned = cleaned.replace(/^(the|an|a)\s+/i, "").trim();
  if (!cleaned || FORBIDDEN_USER_FACING.test(cleaned)) return null;
  // Reject if still identifier-led or identifier-only (non-global checks — avoid lastIndex bugs)
  if (/^[A-Z]{2,12}-\d+\b/.test(cleaned)) return null;
  if (/\b(?:[A-Z]{2,12}-\d+|PR\s*#?\d+|#\d+)\b/i.test(cleaned)) return null;
  if (cleaned.length < 3) return null;
  return cleaned;
}

/** Prefer a short spoken noun phrase for an in-flight investigation. */
export function formatOpenInvestigationLabel(title: string): string | null {
  const cleaned = formatHumanWorkLabel(title);
  if (!cleaned) return null;
  if (/\binvestigation\b/i.test(cleaned)) return cleaned;
  return `${cleaned} investigation`;
}

/** Speakable open-task meaning — never IDs or system jargon. */
export function formatOpenTaskLabel(title: string): string | null {
  return formatHumanWorkLabel(title);
}

function asTheWork(label: string): string {
  if (/^(the|an|a)\s+/i.test(label)) return label;
  if (/\b(work|plan|discussion|review|investigation)\b/i.test(label)) {
    return `the ${label}`;
  }
  return `the ${label} work`;
}

function hasSituationalSignal(signals: SessionOpenBriefSignals): boolean {
  const investigations = (signals.openInvestigationTitles ?? []).filter((t) => t.trim().length > 0);
  if (investigations.length > 0) return true;
  const completed = (signals.recentlyCompletedInvestigationTitles ?? []).filter(
    (t) => t.trim().length > 0,
  );
  if (completed.length > 0) return true;
  const tasks = (signals.openTaskTitles ?? []).filter((t) => t.trim().length > 0);
  if (tasks.length > 0) return true;
  if (
    typeof signals.pendingApprovalsCount === "number" &&
    Number.isFinite(signals.pendingApprovalsCount) &&
    signals.pendingApprovalsCount > 0
  ) {
    return true;
  }
  if (signals.workingContextProjectName?.trim()) return true;
  return false;
}

function approvalsClause(count: number): string {
  if (count === 1) return "You have one approval waiting";
  return `You have ${count} approvals waiting`;
}

/**
 * Build a short CoS opening paragraph from real signals only.
 * Fail closed to a calm generic ask when situational context is thin.
 * Lead with meaning — never ticket IDs.
 */
export function buildSessionOpenBrief(
  signals: SessionOpenBriefSignals = {},
  options?: { greetingKind?: GreetingKind },
): SessionOpenBrief {
  const kind = options?.greetingKind ?? "session_open";
  const now = signals.now ?? new Date();
  const name = founderFirstName(signals.founderDisplayName);
  const greetingWord = timeOfDayGreeting(now);
  const greeting = name ? `${greetingWord}, ${name}.` : `${greetingWord}.`;

  const openTitles = (signals.openInvestigationTitles ?? [])
    .map((t) => formatOpenInvestigationLabel(t))
    .filter((t): t is string => Boolean(t));
  const completedTitles = (signals.recentlyCompletedInvestigationTitles ?? [])
    .map((t) => formatOpenInvestigationLabel(t))
    .filter((t): t is string => Boolean(t));
  const openTaskRefs = (signals.openTaskRefs ?? [])
    .map((ref) => {
      const label = formatOpenTaskLabel(ref.title);
      return label ? { ref, label } : null;
    })
    .filter((entry): entry is { ref: SessionOpenWorkRef; label: string } => Boolean(entry));
  const openTasks = openTaskRefs.length
    ? openTaskRefs.map((entry) => entry.label)
    : (signals.openTaskTitles ?? [])
        .map((t) => formatOpenTaskLabel(t))
        .filter((t): t is string => Boolean(t));
  const primaryTaskRef = openTaskRefs[0]?.ref ?? null;
  const approvals =
    typeof signals.pendingApprovalsCount === "number" &&
    Number.isFinite(signals.pendingApprovalsCount) &&
    signals.pendingApprovalsCount >= 0
      ? Math.floor(signals.pendingApprovalsCount)
      : null;
  const projectName = signals.workingContextProjectName?.trim() || null;

  const usedSignals = {
    hasName: Boolean(name),
    hasWorkingContext: Boolean(projectName),
    openInvestigationCount: openTitles.length,
    recentlyCompletedInvestigationCount: completedTitles.length,
    openTaskCount: openTasks.length,
    pendingApprovalsCount: approvals,
  };

  if (kind === "first_use") {
    const intro = name
      ? `Hey ${name}. I'm Proxy. My job is to help you build and run your projects and companies. Let's start with what you're trying to accomplish.`
      : `Hey, I'm Proxy. My job is to help you build and run your projects and companies. Let's start with what you're trying to accomplish.`;
    return {
      body: intro,
      voiceDisposition: "listen",
      greetingKind: "first_use",
      hideInTranscript: true,
      usedSignals,
    };
  }

  if (kind === "soft_reopen") {
    let body: string;
    if (openTasks.length > 0) {
      body = `Still here. Want to keep going on ${asTheWork(openTasks[0])}?`;
    } else if (openTitles.length > 0) {
      body = `Still here. Want to pick up the ${openTitles[0]}?`;
    } else {
      body = name
        ? `Still here, ${name}. Want to keep going?`
        : `Still here. Want to keep going?`;
    }
    return {
      body,
      voiceDisposition: "listen",
      greetingKind: "soft_reopen",
      hideInTranscript: true,
      usedSignals,
      // The greeting must know WHICH work it solicited: a founder "yes"
      // resolves against this instead of the model improvising (resumption).
      referencedWork: openTasks.length > 0 ? primaryTaskRef ?? undefined : undefined,
    };
  }

  if (!hasSituationalSignal(signals)) {
    return {
      body: `${greeting} What are we working on today?`,
      voiceDisposition: "listen",
      greetingKind: "session_open",
      hideInTranscript: true,
      usedSignals,
    };
  }

  const parts: string[] = [greeting];

  const briefs = signals.returnBriefs ?? [];
  if (briefs.length > 0) {
    // P2b non-negotiable: this line comes from the CommitmentRecord and its
    // receipts, never from stitched titles or chat history.
    parts.push(`While you were away: ${renderReturnBriefGreetingLine(briefs[0]!)}`);
  } else if (completedTitles.length > 0 && openTitles.length === 0) {
    parts.push(`While you were away, I finished looking into the ${completedTitles[0]}.`);
  }

  if (openTitles.length === 1) {
    parts.push(`I'm still looking into the ${openTitles[0]}.`);
  } else if (openTitles.length > 1) {
    parts.push(
      `I'm still looking into a few things, including the ${openTitles[0]}.`,
    );
  } else if (openTasks.length === 1) {
    parts.push(`The biggest thing still open is ${asTheWork(openTasks[0])}.`);
  } else if (openTasks.length > 1) {
    parts.push(
      `A few things are still open — starting with ${asTheWork(openTasks[0])}.`,
    );
  }

  if (approvals != null && approvals > 0) {
    parts.push(`${approvalsClause(approvals)}.`);
  }

  if (
    projectName &&
    openTitles.length === 0 &&
    openTasks.length === 0 &&
    completedTitles.length === 0
  ) {
    parts.push(`We've been focused on ${projectName}.`);
  }

  if (openTitles.length > 0) {
    parts.push("What would you like to tackle while that's running?");
  } else if (openTasks.length > 0) {
    parts.push("Is that still today's priority?");
  } else if (approvals != null && approvals > 0) {
    parts.push("What's most important today?");
  } else if (completedTitles.length > 0) {
    parts.push("Where would you like to go next?");
  } else {
    parts.push("What are we working on today?");
  }

  const body = parts.join(" ").replace(/\s+/g, " ").trim();
  const briefRef =
    briefs.length > 0 && briefs[0]!.issueId && briefs[0]!.issueTitle
      ? {
          issueId: briefs[0]!.issueId,
          identifier: briefs[0]!.issueIdentifier,
          title: briefs[0]!.issueTitle,
        }
      : null;
  return {
    body,
    voiceDisposition: "listen",
    greetingKind: "session_open",
    hideInTranscript: true,
    usedSignals,
    deliveredBriefs: briefs.length > 0 ? briefs : undefined,
    referencedWork:
      briefRef ??
      (openTitles.length === 0 && openTasks.length > 0 ? primaryTaskRef ?? undefined : undefined),
  };
}

export type LoadedSessionOpenSignals = SessionOpenBriefSignals & {
  workingContextProjectId?: string | null;
};

/** Thin meeting-state projection for session-open (Slice 2.2 thin). */
export async function loadSessionOpenSignals(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    roomMetadata: Record<string, unknown> | null | undefined;
    userId?: string | null;
  },
): Promise<LoadedSessionOpenSignals> {
  const founderDisplayName = await loadFounderDisplayName(db, input.userId);
  const working = await loadFreshWorkingContextProject(db, input.roomMetadata);
  const returnBriefs = await loadReturnBriefs(db, { companyId: input.companyId });
  const [openInvestigationTitles, recentlyCompletedInvestigationTitles, openTaskRefs, pendingApprovalsCount] =
    await Promise.all([
      loadOpenInvestigationTitles(db, {
        companyId: input.companyId,
        roomId: input.roomId,
      }),
      loadRecentlyCompletedInvestigationTitles(db, {
        companyId: input.companyId,
        roomId: input.roomId,
      }),
      loadOpenTaskRefs(db, { companyId: input.companyId }),
      loadPendingApprovalsCount(db, {
        companyId: input.companyId,
      }),
    ]);

  return {
    founderDisplayName,
    workingContextProjectName: working?.name ?? null,
    workingContextProjectId: working?.id ?? null,
    openInvestigationTitles,
    recentlyCompletedInvestigationTitles,
    openTaskTitles: openTaskRefs.map((ref) => ref.title),
    openTaskRefs,
    returnBriefs,
    pendingApprovalsCount,
  };
}

async function loadFounderDisplayName(db: Db, userId: string | null | undefined): Promise<string | null> {
  const id = userId?.trim();
  if (!id) return null;
  try {
    const row = await db
      .select({ name: authUsers.name, email: authUsers.email })
      .from(authUsers)
      .where(eq(authUsers.id, id))
      .then((rows) => rows[0] ?? null);
    const name = row?.name?.trim();
    if (name) return name;
    return row?.email?.trim() || null;
  } catch {
    return null;
  }
}

async function loadFreshWorkingContextProject(
  db: Db,
  roomMetadata: Record<string, unknown> | null | undefined,
): Promise<{ id: string; name: string } | null> {
  const context = readWorkingContext(roomMetadata);
  if (!isWorkingContextFresh(context) || !context?.projectId) return null;
  try {
    const row = await db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.id, context.projectId))
      .then((rows) => rows[0] ?? null);
    const name = row?.name?.trim();
    if (!row || !name) return null;
    return { id: row.id, name };
  } catch {
    return null;
  }
}

async function loadOpenInvestigationTitles(
  db: Db,
  input: { companyId: string; roomId: string },
): Promise<string[]> {
  try {
    const rows = await db
      .select({ query: ownedWorkJobs.query })
      .from(ownedWorkJobs)
      .where(
        and(
          eq(ownedWorkJobs.companyId, input.companyId),
          eq(ownedWorkJobs.roomId, input.roomId),
          inArray(ownedWorkJobs.status, ["pending", "running"]),
        ),
      )
      .orderBy(desc(ownedWorkJobs.createdAt))
      .limit(5);
    return rows.map((r) => r.query.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Succeeded investigations in this room within ~36h — honest return signal. */
async function loadRecentlyCompletedInvestigationTitles(
  db: Db,
  input: { companyId: string; roomId: string },
): Promise<string[]> {
  try {
    const since = new Date(Date.now() - 36 * 60 * 60 * 1000);
    const rows = await db
      .select({ query: ownedWorkJobs.query })
      .from(ownedWorkJobs)
      .where(
        and(
          eq(ownedWorkJobs.companyId, input.companyId),
          eq(ownedWorkJobs.roomId, input.roomId),
          eq(ownedWorkJobs.status, "succeeded"),
          gte(ownedWorkJobs.updatedAt, since),
        ),
      )
      .orderBy(desc(ownedWorkJobs.updatedAt))
      .limit(3);
    return rows.map((r) => r.query.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Real open company work for session-open (not plugin/routine churn).
 * Prefer in-flight + founder-blocked; include assigned todo.
 */
async function loadOpenTaskRefs(
  db: Db,
  input: { companyId: string },
): Promise<SessionOpenWorkRef[]> {
  try {
    const rows = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        blockedReasonType: issues.blockedReasonType,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          inArray(issues.status, ["todo", "in_progress", "in_review", "blocked"]),
          sql`coalesce(${issues.originKind}, 'manual') not like 'plugin:%'`,
          sql`coalesce(${issues.originKind}, 'manual') <> 'routine_execution'`,
          or(
            inArray(issues.status, ["in_progress", "in_review"]),
            eq(issues.blockedReasonType, "founder_input"),
            and(
              eq(issues.status, "todo"),
              or(isNotNull(issues.assigneeAgentId), isNotNull(issues.assigneeUserId)),
            ),
          ),
        ),
      )
      .orderBy(
        sql`case ${issues.status}
          when 'in_progress' then 0
          when 'in_review' then 1
          when 'blocked' then 2
          else 3
        end`,
        desc(issues.updatedAt),
      )
      .limit(20);

    const seen = new Set<string>();
    const refs: SessionOpenWorkRef[] = [];
    for (const row of rows) {
      const title = row.title?.trim();
      if (!title) continue;
      // Skip titles that cannot be humanized — don't fall back to IDs
      if (!formatHumanWorkLabel(title)) continue;
      const key = title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ issueId: row.id, identifier: row.identifier ?? null, title });
      if (refs.length >= 5) break;
    }
    return refs;
  } catch {
    return [];
  }
}

/**
 * Cheap pending-approval count for the company (optionally assignee-scoped).
 * Returns null when the query fails so copy never invents a count.
 */
async function loadPendingApprovalsCount(
  db: Db,
  input: { companyId: string },
): Promise<number | null> {
  try {
    // Company-wide pending interactions — same store the Approvals surface reads.
    const row = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, input.companyId),
          eq(issueThreadInteractions.status, "pending"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const count = row?.count;
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
    return count;
  } catch {
    return null;
  }
}

export function sessionOpenMessageMetadata(
  channel: SessionOpenChannel,
  greetingKind: GreetingKind = "session_open",
): Record<string, unknown> {
  return {
    channel,
    voiceDisposition: "listen" as const,
    sessionOpen: true,
    sessionOpenChannel: channel,
    greetingKind,
    hideInTranscript: true,
  };
}

/** @deprecated prefer isSessionOpenGreetingMessage — kept for call-site compatibility */
export function isReusableSessionOpenMessage(
  message:
    | {
        metadata?: Record<string, unknown> | null;
      }
    | null
    | undefined,
): boolean {
  return isSessionOpenGreetingMessage(message);
}

