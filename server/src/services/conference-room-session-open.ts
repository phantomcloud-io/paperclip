/**
 * Conversation Leadership — session-open brief.
 * Pure builder (+ thin signal loaders) for store-backed CoS openings.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers, issueThreadInteractions, ownedWorkJobs, projects } from "@paperclipai/db";
import {
  isWorkingContextFresh,
  readWorkingContext,
} from "./conference-room-working-context.js";

export type SessionOpenChannel = "voice" | "text";

export type SessionOpenBriefSignals = {
  founderDisplayName?: string | null;
  workingContextProjectName?: string | null;
  /** Speakable investigation titles/queries already in flight — never fabricated. */
  openInvestigationTitles?: readonly string[];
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
  usedSignals: {
    hasName: boolean;
    hasWorkingContext: boolean;
    openInvestigationCount: number;
    pendingApprovalsCount: number | null;
  };
};

const FORBIDDEN_USER_FACING = /\b(paperclip|board|issue)\b/i;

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

function sanitizeSpeakable(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[?!.]+$/g, "")
    .trim()
    .slice(0, 80);
}

/** Prefer a short spoken label for an investigation query/title (no leading article). */
export function formatOpenInvestigationLabel(title: string): string | null {
  let cleaned = sanitizeSpeakable(title).replace(/^(the|an|a)\s+/i, "");
  if (!cleaned || FORBIDDEN_USER_FACING.test(cleaned)) return null;
  if (/\binvestigation\b/i.test(cleaned)) return cleaned;
  return `${cleaned} investigation`;
}

function hasSituationalSignal(signals: SessionOpenBriefSignals): boolean {
  const investigations = (signals.openInvestigationTitles ?? []).filter((t) => t.trim().length > 0);
  if (investigations.length > 0) return true;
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
 */
export function buildSessionOpenBrief(signals: SessionOpenBriefSignals = {}): SessionOpenBrief {
  const now = signals.now ?? new Date();
  const name = founderFirstName(signals.founderDisplayName);
  const greetingWord = timeOfDayGreeting(now);
  const greeting = name ? `${greetingWord}, ${name}.` : `${greetingWord}.`;

  const openTitles = (signals.openInvestigationTitles ?? [])
    .map((t) => formatOpenInvestigationLabel(t))
    .filter((t): t is string => Boolean(t));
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
    pendingApprovalsCount: approvals,
  };

  if (!hasSituationalSignal(signals)) {
    return {
      body: `${greeting} What are we working on today?`,
      voiceDisposition: "listen",
      usedSignals,
    };
  }

  const parts: string[] = [greeting];

  if (openTitles.length === 1) {
    parts.push(`We're still waiting on the ${openTitles[0]}.`);
  } else if (openTitles.length > 1) {
    parts.push(
      `We're still waiting on ${openTitles.length} investigations, including the ${openTitles[0]}.`,
    );
  }

  if (approvals != null && approvals > 0) {
    parts.push(`${approvalsClause(approvals)}.`);
  }

  if (projectName && openTitles.length === 0) {
    parts.push(`We're focused on ${projectName}.`);
  }

  if (openTitles.length > 0) {
    parts.push("What would you like to tackle while that's running?");
  } else if (approvals != null && approvals > 0) {
    parts.push("What's most important today?");
  } else {
    parts.push("What are we working on today?");
  }

  const body = parts.join(" ").replace(/\s+/g, " ").trim();
  return {
    body,
    voiceDisposition: "listen",
    usedSignals,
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
  const openInvestigationTitles = await loadOpenInvestigationTitles(db, {
    companyId: input.companyId,
    roomId: input.roomId,
  });
  const pendingApprovalsCount = await loadPendingApprovalsCount(db, {
    companyId: input.companyId,
  });

  return {
    founderDisplayName,
    workingContextProjectName: working?.name ?? null,
    workingContextProjectId: working?.id ?? null,
    openInvestigationTitles,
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

export function sessionOpenMessageMetadata(channel: SessionOpenChannel): Record<string, unknown> {
  return {
    channel,
    voiceDisposition: "listen" as const,
    sessionOpen: true,
    sessionOpenChannel: channel,
  };
}
