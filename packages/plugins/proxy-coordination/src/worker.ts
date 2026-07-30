/**
 * Proxy Coordination — delegation and reporting tools for the Proxy
 * coordinator agent.
 *
 * Intentional exclusion: this plugin does NOT expose a "nudge / wake agent
 * directly" tool built on `ctx.agents.invoke`. That host bridge call
 * (server/src/services/plugin-host-services.ts, `agents.invoke`) only checks
 * company membership and calls `heartbeat.wakeup()` directly — it does NOT
 * run the same invokability/cycle/status/depth/cross-company checks that
 * issue assignment enforces via `assertAssignableAgent()`
 * (server/src/services/issues.ts). Using it here would let an agent wake up
 * any other agent in the company with no org-chart or assignability
 * validation at all, bypassing the safety rails that `assign_work` gets for
 * free by going through `ctx.issues.create`. Do not add an invoke-based tool
 * to this plugin without re-reading this comment and closing that gap
 * first — it is a deliberate scope decision, not a missed feature.
 */
import {
  definePlugin,
  runWorker,
  type PluginContext,
  type ToolResult,
} from "@paperclipai/plugin-sdk";
import type { Agent, Issue } from "@paperclipai/shared";
import { TOOL_NAMES } from "./manifest.js";

interface AssignWorkParams {
  agentId?: string;
  title?: string;
  description?: string;
  projectId?: string;
}

/** Non-terminal statuses that count as "open" work still in flight. */
const OPEN_ISSUE_STATUSES: ReadonlySet<Issue["status"]> = new Set([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
]);

function summarizeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

interface ReportStatusSummary {
  agentId: string;
  name: string;
  title: string | null;
  role: Agent["role"];
  totalAssigned: number;
  openCount: number;
  byStatus: Partial<Record<Issue["status"], number>>;
}

function summarizeReportIssues(issues: Issue[]): Pick<ReportStatusSummary, "totalAssigned" | "openCount" | "byStatus"> {
  const byStatus: Partial<Record<Issue["status"], number>> = {};
  let openCount = 0;
  for (const issue of issues) {
    byStatus[issue.status] = (byStatus[issue.status] ?? 0) + 1;
    if (OPEN_ISSUE_STATUSES.has(issue.status)) openCount += 1;
  }
  return { totalAssigned: issues.length, openCount, byStatus };
}

function formatReportLine(report: ReportStatusSummary): string {
  if (report.totalAssigned === 0) {
    return `${report.name}: no issues assigned.`;
  }
  const statusBreakdown = Object.entries(report.byStatus)
    .map(([status, count]) => `${count} ${status}`)
    .join(", ");
  return `${report.name}: ${report.totalAssigned} assigned (${statusBreakdown}), ${report.openCount} open.`;
}

async function registerToolHandlers(ctx: PluginContext): Promise<void> {
  ctx.tools.register(
    TOOL_NAMES.assignWork,
    {
      displayName: "Assign Work",
      description: "Delegate a piece of work to another agent by creating an issue assigned to them.",
      parametersSchema: {
        type: "object",
        properties: {
          agentId: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          projectId: { type: "string" },
        },
        required: ["agentId", "title"],
      },
    },
    async (params, runCtx): Promise<ToolResult> => {
      const payload = params as AssignWorkParams;
      if (!payload.agentId) {
        return { error: "agentId is required" };
      }
      if (!payload.title) {
        return { error: "title is required" };
      }

      try {
        // Cycle/status/depth/cross-company validity is enforced inside
        // ctx.issues.create -> assertAssignableAgent() on the host. We do
        // not duplicate that logic here — we just surface a rejection.
        const issue = await ctx.issues.create({
          companyId: runCtx.companyId,
          projectId: payload.projectId ?? runCtx.projectId,
          title: payload.title,
          description: payload.description,
          assigneeAgentId: payload.agentId,
        });
        return {
          content: `Assigned "${issue.title}" (issue ${issue.id}) to agent ${payload.agentId}.`,
          data: issue,
        };
      } catch (error) {
        return { error: summarizeError(error) };
      }
    },
  );

  ctx.tools.register(
    TOOL_NAMES.listMyReportsStatus,
    {
      displayName: "List My Reports' Status",
      description: "Summarize the calling agent's direct reports and the status of issues assigned to each of them.",
      parametersSchema: { type: "object", properties: {} },
    },
    async (_params, runCtx): Promise<ToolResult> => {
      const agents = await ctx.agents.list({ companyId: runCtx.companyId });
      // Direct reports only — deliberately does not recurse into
      // reports-of-reports.
      const directReports = agents.filter((agent) => agent.reportsTo === runCtx.agentId);

      if (directReports.length === 0) {
        return {
          content: "No direct reports.",
          data: { reports: [] satisfies ReportStatusSummary[] },
        };
      }

      const reports: ReportStatusSummary[] = await Promise.all(
        directReports.map(async (report) => {
          const issues = await ctx.issues.list({
            companyId: runCtx.companyId,
            assigneeAgentId: report.id,
          });
          return {
            agentId: report.id,
            name: report.name,
            title: report.title,
            role: report.role,
            ...summarizeReportIssues(issues),
          };
        }),
      );

      const summary = [
        `You have ${reports.length} direct report${reports.length === 1 ? "" : "s"}.`,
        ...reports.map(formatReportLine),
      ].join(" ");

      return {
        content: summary,
        data: { reports },
      };
    },
  );
}

const plugin = definePlugin({
  async setup(ctx) {
    await registerToolHandlers(ctx);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
