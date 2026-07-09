import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  approvals,
  companies,
  costEvents,
  heartbeatRuns,
  issueThreadInteractions,
} from "@paperclipai/db";
import { notFound } from "../errors.js";
import {
  computeHeartbeatDurationMs,
  refreshCogsMetrics,
  snapshotCompanyCogsMetrics,
  type CompanyCogsMetricSnapshot,
  type GovernanceEventType,
} from "../metrics/cogs-metrics.js";
import { getUtcMonthStart } from "./dashboard.js";

const COGS_RATES = {
  baselineMarginalCents: 300,
  heartbeatMsPerCent: 7_200_000,
  storageGiBCentsPerMonth: 15,
  agentSlotCentsPerMonth: 25,
  governanceEventCents: 1,
  orphanWorkspaceCents: 50,
} as const;

export type CompanyCogsUsageRollup = {
  companyId: string;
  period: {
    start: string;
    end: string;
  };
  heartbeatDurationMs: {
    count: number;
    sumMs: number;
    avgMs: number | null;
  };
  dbBytes: CompanyCogsMetricSnapshot["dbBytes"];
  s3Bytes: CompanyCogsMetricSnapshot["s3Bytes"];
  governanceEventsTotal: {
    delta: number;
    byEventType: Partial<Record<GovernanceEventType, number>>;
  };
  agentSlotsActive: CompanyCogsMetricSnapshot["agentSlotsActive"];
  orphanExecutionWorkspaces: CompanyCogsMetricSnapshot["orphanExecutionWorkspaces"];
  llmCostCents: number;
  marginalInfrastructureCogsCents: number;
  monthSpendCents: number;
  prometheusSnapshot: CompanyCogsMetricSnapshot;
};

function mapInteractionEventType(kind: string): GovernanceEventType {
  if (kind === "request_confirmation" || kind === "request_checkbox_confirmation") {
    return "board_confirmation";
  }
  return "interaction";
}

export function estimateMarginalInfrastructureCogsCents(input: {
  heartbeatSumMs: number;
  dbBytesTotal: number;
  s3BytesTotal: number;
  agentSlotsTotal: number;
  governanceEventsDelta: number;
  orphanWorkspacesTotal: number;
}): number {
  const storageGiB = (input.dbBytesTotal + input.s3BytesTotal) / 1024 ** 3;
  const heartbeatComponent = input.heartbeatSumMs / COGS_RATES.heartbeatMsPerCent;
  const storageComponent = storageGiB * COGS_RATES.storageGiBCentsPerMonth;
  const agentSlotComponent = input.agentSlotsTotal * COGS_RATES.agentSlotCentsPerMonth;
  const governanceComponent = input.governanceEventsDelta * COGS_RATES.governanceEventCents;
  const orphanComponent = input.orphanWorkspacesTotal * COGS_RATES.orphanWorkspaceCents;

  return Math.round(
    COGS_RATES.baselineMarginalCents +
      heartbeatComponent +
      storageComponent +
      agentSlotComponent +
      governanceComponent +
      orphanComponent,
  );
}

export function cogsUsageService(db: Db) {
  return {
    monthlyRollup: async (companyId: string, now = new Date()): Promise<CompanyCogsUsageRollup> => {
      const company = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);
      if (!company) throw notFound("Company not found");

      const periodStart = getUtcMonthStart(now);
      const periodEnd = now;

      await refreshCogsMetrics(db);
      const prometheusSnapshot = snapshotCompanyCogsMetrics(companyId);

      const heartbeatRows = await db
        .select({
          startedAt: heartbeatRuns.startedAt,
          finishedAt: heartbeatRuns.finishedAt,
          createdAt: heartbeatRuns.createdAt,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            gte(heartbeatRuns.finishedAt, periodStart),
            lt(heartbeatRuns.finishedAt, periodEnd),
            inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "cancelled"]),
          ),
        );

      let heartbeatCount = 0;
      let heartbeatSumMs = 0;
      for (const row of heartbeatRows) {
        const durationMs = computeHeartbeatDurationMs({
          startedAt: row.startedAt,
          finishedAt: row.finishedAt,
          createdAt: row.createdAt,
          contextSnapshot:
            row.contextSnapshot && typeof row.contextSnapshot === "object"
              ? (row.contextSnapshot as Record<string, unknown>)
              : null,
        });
        if (durationMs === null) continue;
        heartbeatCount += 1;
        heartbeatSumMs += durationMs;
      }

      const approvalRows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(approvals)
        .where(
          and(
            eq(approvals.companyId, companyId),
            inArray(approvals.status, ["approved", "rejected", "cancelled"]),
            gte(approvals.decidedAt, periodStart),
            lt(approvals.decidedAt, periodEnd),
          ),
        );
      const interactionRows = await db
        .select({
          kind: issueThreadInteractions.kind,
          count: sql<number>`count(*)::int`,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            inArray(issueThreadInteractions.status, ["accepted", "rejected", "responded"]),
            gte(issueThreadInteractions.resolvedAt, periodStart),
            lt(issueThreadInteractions.resolvedAt, periodEnd),
          ),
        )
        .groupBy(issueThreadInteractions.kind);

      const governanceByEventType: Partial<Record<GovernanceEventType, number>> = {
        approval: Number(approvalRows[0]?.count ?? 0),
      };
      for (const row of interactionRows) {
        const eventType = mapInteractionEventType(row.kind);
        governanceByEventType[eventType] =
          (governanceByEventType[eventType] ?? 0) + Number(row.count ?? 0);
      }
      const governanceDelta = Object.values(governanceByEventType).reduce(
        (sum, value) => sum + (value ?? 0),
        0,
      );

      const [{ llmCost }] = await db
        .select({
          llmCost: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
        })
        .from(costEvents)
        .where(
          and(
            eq(costEvents.companyId, companyId),
            gte(costEvents.occurredAt, periodStart),
            lt(costEvents.occurredAt, periodEnd),
          ),
        );
      const llmCostCents = Number(llmCost ?? 0);

      const marginalInfrastructureCogsCents = estimateMarginalInfrastructureCogsCents({
        heartbeatSumMs,
        dbBytesTotal: prometheusSnapshot.dbBytes.total,
        s3BytesTotal: prometheusSnapshot.s3Bytes.total,
        agentSlotsTotal: prometheusSnapshot.agentSlotsActive.total,
        governanceEventsDelta: governanceDelta,
        orphanWorkspacesTotal:
          (prometheusSnapshot.orphanExecutionWorkspaces.byClassification.orphan ?? 0) +
          (prometheusSnapshot.orphanExecutionWorkspaces.byClassification.expected_replacement ?? 0),
      });

      return {
        companyId,
        period: {
          start: periodStart.toISOString(),
          end: periodEnd.toISOString(),
        },
        heartbeatDurationMs: {
          count: heartbeatCount,
          sumMs: heartbeatSumMs,
          avgMs: heartbeatCount > 0 ? Number((heartbeatSumMs / heartbeatCount).toFixed(2)) : null,
        },
        dbBytes: prometheusSnapshot.dbBytes,
        s3Bytes: prometheusSnapshot.s3Bytes,
        governanceEventsTotal: {
          delta: governanceDelta,
          byEventType: governanceByEventType,
        },
        agentSlotsActive: prometheusSnapshot.agentSlotsActive,
        orphanExecutionWorkspaces: prometheusSnapshot.orphanExecutionWorkspaces,
        llmCostCents,
        marginalInfrastructureCogsCents,
        monthSpendCents: llmCostCents + marginalInfrastructureCogsCents,
        prometheusSnapshot,
      };
    },
  };
}
