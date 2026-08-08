/**
 * Step 2 of the Judgment/Execution lane: staff_team Accept produces WORKING
 * agents, not seats. Pins the budget policy, the hire hook, the delegation
 * plugin bootstrap, and the Docker image actually shipping the plugin.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveStaffedMemberBudgetCents } from "../services/team-staffing-from-recommendation.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const staffingSource = readFileSync(
  path.resolve(here, "../services/team-staffing-from-recommendation.ts"),
  "utf-8",
);
const appSource = readFileSync(path.resolve(here, "../app.ts"), "utf-8");
const dockerfile = readFileSync(path.resolve(here, "../../../Dockerfile"), "utf-8");

describe("staffed member budget policy (shared with capability staffing)", () => {
  it("no company budget → the safe default", () => {
    expect(resolveStaffedMemberBudgetCents(0)).toBe(5_000);
  });

  it("5% of the company budget inside the clamp", () => {
    expect(resolveStaffedMemberBudgetCents(100_000)).toBe(5_000);
    expect(resolveStaffedMemberBudgetCents(60_000)).toBe(3_000);
  });

  it("clamps low: a small company budget still funds a working agent", () => {
    expect(resolveStaffedMemberBudgetCents(10_000)).toBe(1_000);
  });

  it("clamps high: a huge company budget does not over-fund a seat", () => {
    expect(resolveStaffedMemberBudgetCents(1_000_000)).toBe(10_000);
  });

  it("never returns zero — a zero-budget seat is a stop-after-first-cent agent", () => {
    for (const companyBudget of [0, 1, 500, 10_000, 100_000, 10_000_000]) {
      expect(resolveStaffedMemberBudgetCents(companyBudget)).toBeGreaterThan(0);
    }
  });
});

describe("structural pins — working agents, not seats", () => {
  it("staffing no longer creates zero-budget agents", () => {
    expect(staffingSource).not.toContain("budgetMonthlyCents: 0,");
    expect(staffingSource).toContain("budgetMonthlyCents: memberBudgetCents");
  });

  it("every created member gets the real hire hook, with accept provenance, never aborting the Accept", () => {
    expect(staffingSource).toMatch(/notifyHireApproved\(db, \{/);
    expect(staffingSource).toMatch(/source: "approval"/);
    expect(staffingSource).toMatch(/sourceMessageId/);
    // Sequenced but non-fatal — same posture as both pre-existing call sites.
    expect(staffingSource).toMatch(/\}\)\.catch\(\(\) => \{\}\);/);
  });

  it("created members get the enforced budget-policy row and route-hire grants, not just the display column", () => {
    expect(staffingSource).toMatch(/budgets\.upsertPolicy\(/);
    expect(staffingSource).toMatch(/scopeType: "agent"/);
    expect(staffingSource).toMatch(/windowKind: "calendar_month_utc"/);
    expect(staffingSource).toMatch(/ensureMembership\(input\.companyId, "agent"/);
    expect(staffingSource).toMatch(/"tasks:assign"/);
  });

  it("reused zero-budget seats are topped up; funded seats are left alone; no hook on reuse", () => {
    expect(staffingSource).toMatch(/existing\.budgetMonthlyCents \?\? 0\) <= 0/);
    expect(staffingSource).toMatch(/staff-team-topup/);
    const reuseBlock = staffingSource.slice(
      staffingSource.indexOf("const existing = await findAgentByName"),
      staffingSource.indexOf("const role = normalizeRole"),
    );
    expect(reuseBlock).not.toContain("notifyHireApproved");
  });

  it("the delegation plugin is an instance bootstrap guarantee, chained before loadAll", () => {
    expect(appSource).toContain("ensureBundledProxyCoordinationPlugin");
    expect(appSource).toMatch(
      /ensureBundledKubernetesPlugin\(\)\s*\n\s*\.then\(\(\) => ensureBundledProxyCoordinationPlugin\(\)\)\s*\n\s*\.then\(\(\) => loader\.loadAll\(\)\)/,
    );
    expect(appSource).toContain('"paperclipai.plugin-proxy-coordination"');
  });

  it("the Docker image builds and verifies the proxy-coordination plugin, manifest and worker", () => {
    expect(dockerfile).toContain("--filter @paperclipai/plugin-proxy-coordination");
    expect(dockerfile).toContain(
      "test -f packages/plugins/proxy-coordination/dist/manifest.js",
    );
    expect(dockerfile).toContain(
      "test -f packages/plugins/proxy-coordination/dist/worker.js",
    );
  });
});
