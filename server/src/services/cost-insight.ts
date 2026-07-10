import { and, countDistinct, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { costEvents } from "@paperclipai/db";
import { spendRollupService, type SpendRollupDateRange } from "./spend-rollup.js";

export type CostInsightKind = "spend_change" | "top_driver" | "dimension_breakdown";

export type CostInsightDimension = "model" | "agent" | "project" | "ledger";

export interface CostInsightDriver {
  id: string;
  name: string;
  cents: number;
  sharePercent: number;
  runCount?: number;
  deltaCents?: number;
}

export interface CostInsight {
  kind: CostInsightKind;
  headline: string;
  detail?: string;
  deltaCents?: number;
  deltaPercent?: number;
  dimension?: CostInsightDimension;
  drivers?: CostInsightDriver[];
}

export interface CostInsightDateRange {
  from: Date;
  to: Date;
}

export interface CostInsightQuery {
  companyId: string;
  range: CostInsightDateRange;
  projectId?: string;
}

export interface CostInsightSummaryResult {
  insights: CostInsight[];
  period: CostInsightDateRange;
  comparePeriod: CostInsightDateRange;
}

export interface CostInsightDriversResult {
  dimension: CostInsightDimension;
  drivers: CostInsightDriver[];
  period: CostInsightDateRange;
  comparePeriod: CostInsightDateRange;
  totalCents: number;
}

export function buildCompareRange(range: CostInsightDateRange): CostInsightDateRange {
  const durationMs = range.to.getTime() - range.from.getTime();
  const compareTo = new Date(range.from.getTime() - 1);
  const compareFrom = new Date(compareTo.getTime() - durationMs);
  return { from: compareFrom, to: compareTo };
}

export function formatDeltaPercent(current: number, prior: number): number | null {
  if (prior === 0) {
    return current === 0 ? 0 : null;
  }
  return Number((((current - prior) / prior) * 100).toFixed(1));
}

export function formatSpendChangeHeadline(
  deltaPercent: number | null,
  deltaCents: number,
  priorTotalCents: number,
  currentTotalCents: number,
): string {
  if (currentTotalCents === 0 && priorTotalCents === 0) {
    return "No spend in this period";
  }
  if (priorTotalCents === 0 && currentTotalCents > 0) {
    return "New spend this period";
  }
  if (deltaCents === 0) return "Spend unchanged vs prior period";
  if (deltaPercent == null) {
    return deltaCents > 0 ? "Spend increased vs prior period" : "Spend decreased vs prior period";
  }
  const direction = deltaCents > 0 ? "up" : "down";
  const magnitude = Math.abs(deltaPercent);
  return `Spend ${direction} ${magnitude}% vs prior period`;
}

export function sharePercent(partCents: number, totalCents: number): number {
  if (totalCents <= 0) return 0;
  return Number(((partCents / totalCents) * 100).toFixed(1));
}

function toSpendRange(range: CostInsightDateRange): SpendRollupDateRange {
  return { from: range.from, to: range.to };
}

function formatModelLabel(model: string): string {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return "Unknown model";
  if (normalized.includes("claude-sonnet") || normalized.includes("claude_sonnet")) return "Claude Sonnet";
  if (normalized.includes("claude-opus") || normalized.includes("claude_opus")) return "Claude Opus";
  if (normalized.includes("claude-haiku") || normalized.includes("claude_haiku")) return "Claude Haiku";
  return model.trim();
}

function formatCentsForDetail(cents: number): string {
  const dollars = cents / 100;
  return dollars >= 0 ? `+$${dollars.toFixed(2)}` : `-$${Math.abs(dollars).toFixed(2)}`;
}

export function formatAgentRunHeadline(name: string, runs: number, deltaCents: number): string {
  const runsLabel = `${runs} run${runs === 1 ? "" : "s"}`;
  if (Math.abs(deltaCents) < 1) {
    return `${name} = ${runsLabel}`;
  }
  return `${name} = ${runsLabel} (${formatCentsForDetail(deltaCents)})`;
}

export function costInsightService(db: Db) {
  const spendRollup = spendRollupService(db);

  async function companyRollupTotal(companyId: string, range: CostInsightDateRange, projectId?: string) {
    if (projectId) {
      const rollup = await spendRollup.rollup({
        companyId,
        dimension: "project",
        projectId,
        range: toSpendRange(range),
      });
      return rollup;
    }
    return spendRollup.rollup({
      companyId,
      dimension: "company",
      range: toSpendRange(range),
    });
  }

  async function inferenceByModel(companyId: string, range: CostInsightDateRange, projectId?: string) {
    const conditions = [
      eq(costEvents.companyId, companyId),
      gte(costEvents.occurredAt, range.from),
      lte(costEvents.occurredAt, range.to),
    ];
    if (projectId) conditions.push(eq(costEvents.projectId, projectId));

    const rows = await db
      .select({
        model: costEvents.model,
        cents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
      })
      .from(costEvents)
      .where(and(...conditions))
      .groupBy(costEvents.model);

    return rows
      .map((row) => {
        const model = row.model ?? "unknown";
        return {
          id: model,
          name: formatModelLabel(model),
          cents: Number(row.cents ?? 0),
        };
      })
      .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name));
  }

  async function runCountsByAgent(companyId: string, range: CostInsightDateRange, projectId?: string) {
    const conditions = [
      eq(costEvents.companyId, companyId),
      gte(costEvents.occurredAt, range.from),
      lte(costEvents.occurredAt, range.to),
      isNotNull(costEvents.heartbeatRunId),
    ];
    if (projectId) conditions.push(eq(costEvents.projectId, projectId));
    const rows = await db
      .select({
        agentId: costEvents.agentId,
        runCount: countDistinct(costEvents.heartbeatRunId),
      })
      .from(costEvents)
      .where(and(...conditions))
      .groupBy(costEvents.agentId);

    return new Map(
      rows.map((row) => [String(row.agentId), Number(row.runCount ?? 0)]),
    );
  }

  async function buildSummary(query: CostInsightQuery): Promise<CostInsightSummaryResult> {
    const comparePeriod = buildCompareRange(query.range);
    const [currentRollup, priorRollup] = await Promise.all([
      companyRollupTotal(query.companyId, query.range, query.projectId),
      companyRollupTotal(query.companyId, comparePeriod, query.projectId),
    ]);

    const insights: CostInsight[] = [];
    const deltaCents = currentRollup.totalCents - priorRollup.totalCents;
    const deltaPercent = formatDeltaPercent(currentRollup.totalCents, priorRollup.totalCents);

    insights.push({
      kind: "spend_change",
      headline: formatSpendChangeHeadline(
        deltaPercent,
        deltaCents,
        priorRollup.totalCents,
        currentRollup.totalCents,
      ),
      detail: `Total ${formatCentsForDetail(deltaCents)} (${currentRollup.totalCents}¢ vs ${priorRollup.totalCents}¢ prior)`,
      deltaCents,
      deltaPercent: deltaPercent ?? undefined,
    });

    if (currentRollup.totalCents > 0) {
      const inferenceShare = sharePercent(currentRollup.inferenceCents, currentRollup.totalCents);
      const platformShare = sharePercent(currentRollup.platformCents, currentRollup.totalCents);
      insights.push({
        kind: "dimension_breakdown",
        headline: `Inference ${inferenceShare}% · Platform ${platformShare}% of spend`,
        dimension: "ledger",
        drivers: [
          {
            id: "inference",
            name: "AI inference",
            cents: currentRollup.inferenceCents,
            sharePercent: inferenceShare,
          },
          {
            id: "platform",
            name: "Platform / runtime",
            cents: currentRollup.platformCents,
            sharePercent: platformShare,
          },
        ],
      });
    }

    const modelRows = await inferenceByModel(query.companyId, query.range, query.projectId);
    if (modelRows.length > 0 && currentRollup.inferenceCents > 0) {
      const top = modelRows[0];
      insights.push({
        kind: "top_driver",
        headline: `${top.name} = ${sharePercent(top.cents, currentRollup.inferenceCents)}% of inference`,
        dimension: "model",
        drivers: modelRows.slice(0, 5).map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.cents,
          sharePercent: sharePercent(row.cents, currentRollup.inferenceCents),
        })),
      });
    }

    const agentRollup = await spendRollup.rollup({
      companyId: query.companyId,
      dimension: "agent",
      range: toSpendRange(query.range),
      projectId: query.projectId,
    });
    const priorAgentRollup = await spendRollup.rollup({
      companyId: query.companyId,
      dimension: "agent",
      range: toSpendRange(comparePeriod),
      projectId: query.projectId,
    });
    const priorByAgent = new Map(
      (priorAgentRollup.children ?? []).map((row) => [row.id, row.totalCents]),
    );
    const runCounts = await runCountsByAgent(query.companyId, query.range, query.projectId);

    const agentChildren = agentRollup.children ?? [];
    if (agentChildren.length > 0 && currentRollup.totalCents > 0) {
      const topAgent = agentChildren[0];
      const priorAgentCents = priorByAgent.get(topAgent.id) ?? 0;
      const agentDelta = topAgent.totalCents - priorAgentCents;
      const runs = runCounts.get(topAgent.id) ?? 0;
      insights.push({
        kind: "top_driver",
        headline: formatAgentRunHeadline(topAgent.name, runs, agentDelta),
        detail: `${sharePercent(topAgent.totalCents, currentRollup.totalCents)}% of total spend`,
        dimension: "agent",
        drivers: agentChildren.slice(0, 5).map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.totalCents,
          sharePercent: sharePercent(row.totalCents, currentRollup.totalCents),
          runCount: runCounts.get(row.id) ?? 0,
          deltaCents: row.totalCents - (priorByAgent.get(row.id) ?? 0),
        })),
      });
    }

    const projectChildren = currentRollup.children ?? [];
    if (!query.projectId && projectChildren.length > 0 && currentRollup.totalCents > 0) {
      insights.push({
        kind: "top_driver",
        headline: `${projectChildren[0].name} leads project spend`,
        dimension: "project",
        drivers: projectChildren.slice(0, 5).map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.totalCents,
          sharePercent: sharePercent(row.totalCents, currentRollup.totalCents),
        })),
      });
    }

    return {
      insights,
      period: query.range,
      comparePeriod,
    };
  }

  async function buildDrivers(
    query: CostInsightQuery,
    dimension: CostInsightDimension,
  ): Promise<CostInsightDriversResult> {
    const comparePeriod = buildCompareRange(query.range);
    const currentRollup = await companyRollupTotal(query.companyId, query.range, query.projectId);
    const totalCents = currentRollup.totalCents;

    if (dimension === "model") {
      const modelRows = await inferenceByModel(query.companyId, query.range, query.projectId);
      const inferenceTotal = currentRollup.inferenceCents;
      return {
        dimension,
        totalCents: inferenceTotal,
        period: query.range,
        comparePeriod,
        drivers: modelRows.map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.cents,
          sharePercent: sharePercent(row.cents, inferenceTotal),
        })),
      };
    }

    if (dimension === "agent") {
      const agentRollup = await spendRollup.rollup({
        companyId: query.companyId,
        dimension: "agent",
        range: toSpendRange(query.range),
        projectId: query.projectId,
      });
      const priorAgentRollup = await spendRollup.rollup({
        companyId: query.companyId,
        dimension: "agent",
        range: toSpendRange(comparePeriod),
        projectId: query.projectId,
      });
      const priorByAgent = new Map(
        (priorAgentRollup.children ?? []).map((row) => [row.id, row.totalCents]),
      );
      const runCounts = await runCountsByAgent(query.companyId, query.range, query.projectId);
      const children = agentRollup.children ?? [];
      return {
        dimension,
        totalCents,
        period: query.range,
        comparePeriod,
        drivers: children.map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.totalCents,
          sharePercent: sharePercent(row.totalCents, totalCents),
          runCount: runCounts.get(row.id) ?? 0,
          deltaCents: row.totalCents - (priorByAgent.get(row.id) ?? 0),
        })),
      };
    }

    if (dimension === "project") {
      const children = currentRollup.children ?? [];
      return {
        dimension,
        totalCents,
        period: query.range,
        comparePeriod,
        drivers: children.map((row) => ({
          id: row.id,
          name: row.name,
          cents: row.totalCents,
          sharePercent: sharePercent(row.totalCents, totalCents),
        })),
      };
    }

    const inferenceShare = sharePercent(currentRollup.inferenceCents, totalCents);
    const platformShare = sharePercent(currentRollup.platformCents, totalCents);
    return {
      dimension: "ledger",
      totalCents,
      period: query.range,
      comparePeriod,
      drivers: [
        {
          id: "inference",
          name: "AI inference",
          cents: currentRollup.inferenceCents,
          sharePercent: inferenceShare,
        },
        {
          id: "platform",
          name: "Platform / runtime",
          cents: currentRollup.platformCents,
          sharePercent: platformShare,
        },
      ],
    };
  }

  return {
    summary: buildSummary,
    drivers: buildDrivers,
  };
}
