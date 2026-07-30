import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { Agent, Issue } from "@paperclipai/shared";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

const COMPANY_ID = "company-1";

function agentFixture(input: Partial<Agent> & Pick<Agent, "id" | "companyId" | "name">): Agent {
  const now = new Date();
  const { id, companyId, name, ...rest } = input;
  return {
    id,
    companyId,
    name,
    urlKey: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    role: "engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
  } as Agent;
}

function issueFixture(input: Partial<Issue> & Pick<Issue, "id" | "companyId" | "assigneeAgentId">): Issue {
  const now = new Date();
  const { id, companyId, assigneeAgentId, ...rest } = input;
  return {
    id,
    companyId,
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Untitled",
    description: null,
    status: "todo",
    workMode: "standard",
    priority: "medium",
    assigneeAgentId,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    responsibleUserId: null,
    issueNumber: null,
    identifier: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
  } as Issue;
}

async function setupHarness() {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

describe("proxy-coordination plugin", () => {
  describe("assign_work", () => {
    it("calls ctx.issues.create with assigneeAgentId set from params.agentId", async () => {
      const harness = await setupHarness();
      const created = issueFixture({ id: "issue-1", companyId: COMPANY_ID, assigneeAgentId: "agent-report-1", title: "Do the thing" });
      const createSpy = vi.spyOn(harness.ctx.issues, "create").mockResolvedValue(created);

      const result = await harness.executeTool(
        "assign_work",
        { agentId: "agent-report-1", title: "Do the thing", description: "Details here", projectId: "project-9" },
        { companyId: COMPANY_ID, agentId: "agent-proxy", projectId: "project-default" },
      );

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: COMPANY_ID,
          assigneeAgentId: "agent-report-1",
          title: "Do the thing",
          description: "Details here",
          projectId: "project-9",
        }),
      );
      expect(result.error).toBeUndefined();
      expect(result.data).toEqual(created);
    });

    it("falls back to the caller's projectId when none is provided", async () => {
      const harness = await setupHarness();
      const created = issueFixture({ id: "issue-2", companyId: COMPANY_ID, assigneeAgentId: "agent-report-1" });
      const createSpy = vi.spyOn(harness.ctx.issues, "create").mockResolvedValue(created);

      await harness.executeTool(
        "assign_work",
        { agentId: "agent-report-1", title: "No project override" },
        { companyId: COMPANY_ID, agentId: "agent-proxy", projectId: "project-default" },
      );

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "project-default" }),
      );
    });

    it("converts a thrown assignability rejection into a { error } tool result, not an uncaught exception", async () => {
      const harness = await setupHarness();
      vi.spyOn(harness.ctx.issues, "create").mockRejectedValue(
        new Error("Assignment would create a reporting cycle"),
      );

      const result = await harness.executeTool(
        "assign_work",
        { agentId: "agent-cyclic", title: "Should be rejected" },
        { companyId: COMPANY_ID, agentId: "agent-proxy", projectId: "project-default" },
      );

      expect(result.error).toBe("Assignment would create a reporting cycle");
      expect(result.data).toBeUndefined();
    });

    it("returns a { error } result for missing required params without calling ctx.issues.create", async () => {
      const harness = await setupHarness();
      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      const missingAgentId = await harness.executeTool(
        "assign_work",
        { title: "No agent specified" },
        { companyId: COMPANY_ID, agentId: "agent-proxy", projectId: "project-default" },
      );
      expect(missingAgentId.error).toBe("agentId is required");

      const missingTitle = await harness.executeTool(
        "assign_work",
        { agentId: "agent-report-1" },
        { companyId: COMPANY_ID, agentId: "agent-proxy", projectId: "project-default" },
      );
      expect(missingTitle.error).toBe("title is required");

      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  describe("list_my_reports_status", () => {
    it("excludes an agent whose reportsTo points at one of the caller's direct reports", async () => {
      const harness = await setupHarness();
      const proxy = agentFixture({ id: "agent-proxy", companyId: COMPANY_ID, name: "Proxy", role: "ceo", reportsTo: null });
      const directReport = agentFixture({ id: "agent-direct", companyId: COMPANY_ID, name: "Direct Report", role: "engineer", reportsTo: proxy.id });
      const indirectReport = agentFixture({ id: "agent-indirect", companyId: COMPANY_ID, name: "Indirect Report", role: "qa", reportsTo: directReport.id });
      harness.seed({ agents: [proxy, directReport, indirectReport] });

      await harness.ctx.issues.create({ companyId: COMPANY_ID, title: "Direct's issue", assigneeAgentId: directReport.id, status: "in_progress" });
      await harness.ctx.issues.create({ companyId: COMPANY_ID, title: "Indirect's issue", assigneeAgentId: indirectReport.id, status: "in_progress" });

      const result = await harness.executeTool(
        "list_my_reports_status",
        {},
        { companyId: COMPANY_ID, agentId: proxy.id, projectId: "project-default" },
      );

      const data = result.data as { reports: Array<{ agentId: string; totalAssigned: number }> };
      expect(data.reports).toHaveLength(1);
      expect(data.reports[0]?.agentId).toBe(directReport.id);
      expect(data.reports[0]?.totalAssigned).toBe(1);
      expect(data.reports.some((r) => r.agentId === indirectReport.id)).toBe(false);
    });

    it("summarizes counts by status for a direct report with multiple issues", async () => {
      const harness = await setupHarness();
      const proxy = agentFixture({ id: "agent-proxy", companyId: COMPANY_ID, name: "Proxy", role: "ceo" });
      const report = agentFixture({ id: "agent-report", companyId: COMPANY_ID, name: "QA Agent", role: "qa", reportsTo: proxy.id });
      harness.seed({ agents: [proxy, report] });

      await harness.ctx.issues.create({ companyId: COMPANY_ID, title: "A", assigneeAgentId: report.id, status: "in_progress" });
      await harness.ctx.issues.create({ companyId: COMPANY_ID, title: "B", assigneeAgentId: report.id, status: "blocked" });
      await harness.ctx.issues.create({ companyId: COMPANY_ID, title: "C", assigneeAgentId: report.id, status: "done" });

      const result = await harness.executeTool(
        "list_my_reports_status",
        {},
        { companyId: COMPANY_ID, agentId: proxy.id, projectId: "project-default" },
      );

      const data = result.data as { reports: Array<{ agentId: string; totalAssigned: number; openCount: number; byStatus: Record<string, number> }> };
      const qaSummary = data.reports.find((r) => r.agentId === report.id);
      expect(qaSummary?.totalAssigned).toBe(3);
      expect(qaSummary?.openCount).toBe(2); // in_progress + blocked are open, done is not
      expect(qaSummary?.byStatus).toMatchObject({ in_progress: 1, blocked: 1, done: 1 });
      expect(result.content).toContain("QA Agent");
    });

    it("handles zero direct reports cleanly with no crash and an empty response", async () => {
      const harness = await setupHarness();
      const proxy = agentFixture({ id: "agent-proxy", companyId: COMPANY_ID, name: "Proxy", role: "ceo" });
      const unrelated = agentFixture({ id: "agent-unrelated", companyId: COMPANY_ID, name: "Unrelated", role: "engineer", reportsTo: null });
      harness.seed({ agents: [proxy, unrelated] });

      const result = await harness.executeTool(
        "list_my_reports_status",
        {},
        { companyId: COMPANY_ID, agentId: proxy.id, projectId: "project-default" },
      );

      expect(result.error).toBeUndefined();
      const data = result.data as { reports: unknown[] };
      expect(data.reports).toEqual([]);
      expect(result.content).toBe("No direct reports.");
    });
  });
});
