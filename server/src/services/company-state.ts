import { and, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  approvals,
  companies,
  companyIntegrations,
  goals,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { notFound } from "../errors.js";

const DEFAULT_MAX_MARKDOWN_CHARS = 6_000;
const RECENT_DONE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export type CompanyStateSnapshotOptions = {
  maxMarkdownChars?: number;
  recentIssueLimit?: number;
  blockedIssueLimit?: number;
  agentLimit?: number;
  initiativeLimit?: number;
  pendingApprovalLimit?: number;
};

export type CompanyStateIssueSummary = {
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeName: string | null;
};

export type CompanyStateAgentSummary = {
  name: string;
  role: string;
  status: string;
  currentIssueIdentifier: string | null;
};

export type CompanyStateIntegrationSummary = {
  provider: string;
  status: string;
  externalRef: string | null;
};

export type CompanyStateInitiativeSummary = {
  title: string;
  status: string;
  level: string;
};

export type CompanyStateApprovalSummary = {
  type: string;
  title: string | null;
  requestedAt: string;
};

export type CompanyStateRunHealth = {
  date: string;
  succeeded: number;
  failed: number;
  total: number;
  successRatePercent: number | null;
};

export type CompanyStateSnapshot = {
  companyId: string;
  generatedAt: string;
  initiatives: CompanyStateInitiativeSummary[];
  activeIssues: CompanyStateIssueSummary[];
  blockedIssues: CompanyStateIssueSummary[];
  recentlyDoneIssues: CompanyStateIssueSummary[];
  agents: CompanyStateAgentSummary[];
  integrations: CompanyStateIntegrationSummary[];
  runHealthToday: CompanyStateRunHealth;
  pendingApprovals: CompanyStateApprovalSummary[];
  taskCounts: {
    open: number;
    inProgress: number;
    blocked: number;
    inReview: number;
  };
};

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function startOfUtcDay(date: Date): Date {
  return new Date(`${utcDateKey(date)}T00:00:00.000Z`);
}

function readApprovalTitle(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  const title = payload.title;
  return typeof title === "string" && title.trim().length > 0 ? title.trim() : null;
}

function truncateMarkdown(markdown: string, maxChars: number): string {
  if (markdown.length <= maxChars) return markdown;
  return `${markdown.slice(0, Math.max(0, maxChars - 24)).trimEnd()}\n\n… (snapshot truncated)`;
}

export function formatCompanyStateSnapshotMarkdown(snapshot: CompanyStateSnapshot): string {
  const lines: string[] = [
    `Generated: ${snapshot.generatedAt}`,
    "",
    "### Task counts",
    `- Open: ${snapshot.taskCounts.open}`,
    `- In progress: ${snapshot.taskCounts.inProgress}`,
    `- In review: ${snapshot.taskCounts.inReview}`,
    `- Blocked: ${snapshot.taskCounts.blocked}`,
  ];

  if (snapshot.initiatives.length > 0) {
    lines.push("", "### Active initiatives");
    for (const initiative of snapshot.initiatives) {
      lines.push(`- ${initiative.title} (${initiative.level}, ${initiative.status})`);
    }
  }

  if (snapshot.integrations.length > 0) {
    lines.push("", "### Integrations");
    for (const integration of snapshot.integrations) {
      const ref = integration.externalRef ? ` · ${integration.externalRef}` : "";
      lines.push(`- ${integration.provider}: ${integration.status}${ref}`);
    }
  } else {
    lines.push("", "### Integrations", "- None configured");
  }

  lines.push(
    "",
    "### Run health (today UTC)",
    `- ${snapshot.runHealthToday.date}: ${snapshot.runHealthToday.succeeded} succeeded, ${snapshot.runHealthToday.failed} failed (${snapshot.runHealthToday.total} total${
      snapshot.runHealthToday.successRatePercent == null
        ? ""
        : `, ${snapshot.runHealthToday.successRatePercent}% success`
    })`,
  );

  if (snapshot.activeIssues.length > 0) {
    lines.push("", "### Active work");
    for (const issue of snapshot.activeIssues) {
      const id = issue.identifier ?? "issue";
      const assignee = issue.assigneeName ? ` · ${issue.assigneeName}` : "";
      lines.push(`- [${id}] ${issue.title} (${issue.status}, ${issue.priority})${assignee}`);
    }
  }

  if (snapshot.blockedIssues.length > 0) {
    lines.push("", "### Blockers");
    for (const issue of snapshot.blockedIssues) {
      const id = issue.identifier ?? "issue";
      lines.push(`- [${id}] ${issue.title}`);
    }
  }

  if (snapshot.recentlyDoneIssues.length > 0) {
    lines.push("", "### Recently completed");
    for (const issue of snapshot.recentlyDoneIssues) {
      const id = issue.identifier ?? "issue";
      lines.push(`- [${id}] ${issue.title}`);
    }
  }

  if (snapshot.agents.length > 0) {
    lines.push("", "### Agent availability");
    for (const agent of snapshot.agents) {
      const current = agent.currentIssueIdentifier ? ` · on ${agent.currentIssueIdentifier}` : "";
      lines.push(`- ${agent.name} (${agent.role}): ${agent.status}${current}`);
    }
  }

  if (snapshot.pendingApprovals.length > 0) {
    lines.push("", "### Pending human approvals");
    for (const approval of snapshot.pendingApprovals) {
      const title = approval.title ? `: ${approval.title}` : "";
      lines.push(`- ${approval.type}${title}`);
    }
  }

  return lines.join("\n");
}

function toIssueSummary(
  row: {
    identifier: string | null;
    title: string;
    status: string;
    priority: string;
    assigneeName: string | null;
  },
): CompanyStateIssueSummary {
  return {
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    priority: row.priority,
    assigneeName: row.assigneeName,
  };
}

export function companyStateService(db: Db) {
  return {
    snapshot: async (
      companyId: string,
      opts: CompanyStateSnapshotOptions = {},
    ): Promise<CompanyStateSnapshot> => {
      const company = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);
      if (!company) throw notFound("Company not found");

      const recentIssueLimit = opts.recentIssueLimit ?? 8;
      const blockedIssueLimit = opts.blockedIssueLimit ?? 6;
      const agentLimit = opts.agentLimit ?? 12;
      const initiativeLimit = opts.initiativeLimit ?? 6;
      const pendingApprovalLimit = opts.pendingApprovalLimit ?? 5;
      const now = new Date();
      const todayStart = startOfUtcDay(now);
      const recentDoneCutoff = new Date(now.getTime() - RECENT_DONE_LOOKBACK_MS);

      const [
        initiativeRows,
        activeIssueRows,
        blockedIssueRows,
        recentlyDoneRows,
        agentRows,
        integrationRows,
        pendingApprovalRows,
        taskCountRows,
        runHealthRows,
      ] = await Promise.all([
        db
          .select({
            title: goals.title,
            status: goals.status,
            level: goals.level,
          })
          .from(goals)
          .where(and(eq(goals.companyId, companyId), eq(goals.status, "active")))
          .orderBy(desc(goals.updatedAt))
          .limit(initiativeLimit),
        db
          .select({
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            priority: issues.priority,
            assigneeName: agents.name,
          })
          .from(issues)
          .leftJoin(agents, eq(issues.assigneeAgentId, agents.id))
          .where(
            and(
              eq(issues.companyId, companyId),
              inArray(issues.status, ["in_progress", "in_review", "todo"]),
            ),
          )
          .orderBy(desc(issues.updatedAt))
          .limit(recentIssueLimit),
        db
          .select({
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            priority: issues.priority,
            assigneeName: agents.name,
          })
          .from(issues)
          .leftJoin(agents, eq(issues.assigneeAgentId, agents.id))
          .where(and(eq(issues.companyId, companyId), eq(issues.status, "blocked")))
          .orderBy(desc(issues.updatedAt))
          .limit(blockedIssueLimit),
        db
          .select({
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            priority: issues.priority,
            assigneeName: agents.name,
          })
          .from(issues)
          .leftJoin(agents, eq(issues.assigneeAgentId, agents.id))
          .where(
            and(
              eq(issues.companyId, companyId),
              eq(issues.status, "done"),
              gte(issues.completedAt, recentDoneCutoff),
            ),
          )
          .orderBy(desc(issues.completedAt))
          .limit(recentIssueLimit),
        db
          .select({
            id: agents.id,
            name: agents.name,
            role: agents.role,
            status: agents.status,
          })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              notInArray(agents.status, ["terminated", "pending_approval"]),
            ),
          )
          .orderBy(desc(agents.updatedAt))
          .limit(agentLimit),
        db
          .select({
            provider: companyIntegrations.provider,
            status: companyIntegrations.status,
            externalRef: companyIntegrations.externalRef,
          })
          .from(companyIntegrations)
          .where(eq(companyIntegrations.companyId, companyId))
          .orderBy(companyIntegrations.provider),
        db
          .select({
            type: approvals.type,
            payload: approvals.payload,
            createdAt: approvals.createdAt,
          })
          .from(approvals)
          .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")))
          .orderBy(desc(approvals.createdAt))
          .limit(pendingApprovalLimit),
        db
          .select({ status: issues.status, count: sql<number>`count(*)` })
          .from(issues)
          .where(eq(issues.companyId, companyId))
          .groupBy(issues.status),
        db
          .select({
            status: heartbeatRuns.status,
            count: sql<number>`count(*)::double precision`,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, companyId), gte(heartbeatRuns.createdAt, todayStart)))
          .groupBy(heartbeatRuns.status),
      ]);

      const runningAgentIds = agentRows
        .filter((agent) => agent.status === "running")
        .map((agent) => agent.id);
      const currentIssueByAgentId = new Map<string, string | null>();
      if (runningAgentIds.length > 0) {
        const currentIssueRows = await db
          .select({
            assigneeAgentId: issues.assigneeAgentId,
            identifier: issues.identifier,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              inArray(issues.assigneeAgentId, runningAgentIds),
              eq(issues.status, "in_progress"),
            ),
          )
          .orderBy(desc(issues.updatedAt));
        for (const row of currentIssueRows) {
          if (!row.assigneeAgentId || currentIssueByAgentId.has(row.assigneeAgentId)) continue;
          currentIssueByAgentId.set(row.assigneeAgentId, row.identifier);
        }
      }

      const taskCounts = {
        open: 0,
        inProgress: 0,
        blocked: 0,
        inReview: 0,
      };
      for (const row of taskCountRows) {
        const count = Number(row.count);
        if (row.status === "in_progress") taskCounts.inProgress += count;
        if (row.status === "blocked") taskCounts.blocked += count;
        if (row.status === "in_review") taskCounts.inReview += count;
        if (row.status !== "done" && row.status !== "cancelled") taskCounts.open += count;
      }

      let succeeded = 0;
      let failed = 0;
      let total = 0;
      for (const row of runHealthRows) {
        const count = Number(row.count);
        total += count;
        if (row.status === "succeeded") succeeded += count;
        else if (row.status === "failed" || row.status === "timed_out") failed += count;
      }

      return {
        companyId,
        generatedAt: now.toISOString(),
        initiatives: initiativeRows.map((row) => ({
          title: row.title,
          status: row.status,
          level: row.level,
        })),
        activeIssues: activeIssueRows.map((row) => toIssueSummary(row)),
        blockedIssues: blockedIssueRows.map((row) => toIssueSummary(row)),
        recentlyDoneIssues: recentlyDoneRows.map((row) => toIssueSummary(row)),
        agents: agentRows.map((row) => ({
          name: row.name,
          role: row.role,
          status: row.status,
          currentIssueIdentifier: currentIssueByAgentId.get(row.id) ?? null,
        })),
        integrations: integrationRows.map((row) => ({
          provider: row.provider,
          status: row.status,
          externalRef: row.externalRef,
        })),
        runHealthToday: {
          date: utcDateKey(now),
          succeeded,
          failed,
          total,
          successRatePercent:
            total > 0 ? Number(((succeeded / total) * 100).toFixed(1)) : null,
        },
        pendingApprovals: pendingApprovalRows.map((row) => ({
          type: row.type,
          title: readApprovalTitle(row.payload as Record<string, unknown>),
          requestedAt: row.createdAt.toISOString(),
        })),
        taskCounts,
      };
    },

    snapshotMarkdown: async (
      companyId: string,
      opts: CompanyStateSnapshotOptions = {},
    ): Promise<string> => {
      const { markdown } = await companyStateService(db).snapshotWithMarkdown(companyId, opts);
      return markdown;
    },

    /**
     * Snapshot plus its rendered markdown from one load, so consumers that
     * need both (Working Understanding's bundle) never parse markdown back
     * into structure and never load the snapshot twice. The markdown bytes
     * are exactly snapshotMarkdown's — that method now delegates here.
     */
    snapshotWithMarkdown: async (
      companyId: string,
      opts: CompanyStateSnapshotOptions = {},
    ): Promise<{ snapshot: CompanyStateSnapshot; markdown: string }> => {
      const snapshot = await companyStateService(db).snapshot(companyId, opts);
      const maxChars = opts.maxMarkdownChars ?? DEFAULT_MAX_MARKDOWN_CHARS;
      return {
        snapshot,
        markdown: truncateMarkdown(formatCompanyStateSnapshotMarkdown(snapshot), maxChars),
      };
    },
  };
}
