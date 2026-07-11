import { and, desc, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  companies,
  costEvents,
  financeEvents,
  issues,
  projects,
} from "@paperclipai/db";
import { badRequest, notFound } from "../errors.js";

export type SpendRollupDimension = "company" | "project" | "agent" | "agentSubtree" | "execution";

// Stable synthetic bucket for cost/finance events that cannot be resolved to a project
// (no direct projectId and no run->issue->project link). Company-dimension totals must
// include this spend so downstream consumers (e.g. cost-insight sharePercent math) divide
// by the true company total instead of a project-linked subset. See inferenceByProject /
// platformByProject below.
export const UNATTRIBUTED_PROJECT_ID = "unattributed";
export const UNATTRIBUTED_PROJECT_NAME = "Unattributed";

export interface SpendRollupDateRange {
  from?: Date;
  to?: Date;
}

export interface SpendRollupQuery {
  companyId: string;
  dimension: SpendRollupDimension;
  range?: SpendRollupDateRange;
  projectId?: string;
  agentId?: string;
  heartbeatRunId?: string;
}

export interface SpendRollup {
  id: string;
  name: string;
  dimension: SpendRollupDimension;
  inferenceCents: number;
  platformCents: number;
  totalCents: number;
  tokenCount: number;
  runtimeSeconds: number;
  children?: SpendRollup[];
}

type LedgerSlice = {
  id: string;
  name: string;
  inferenceCents: number;
  platformCents: number;
  tokenCount: number;
  runtimeSeconds: number;
};

function sumAsNumber(column: typeof costEvents.costCents) {
  return sql<number>`coalesce(sum(${column}), 0)::double precision`;
}

function buildRunProjectLinksSubquery(db: Db, companyId: string) {
  const issueIdAsText = sql<string>`${issues.id}::text`;
  return db
    .selectDistinctOn([activityLog.runId, issues.projectId], {
      runId: activityLog.runId,
      projectId: issues.projectId,
    })
    .from(activityLog)
    .innerJoin(
      issues,
      and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueIdAsText)),
    )
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(issues.companyId, companyId),
        isNotNull(activityLog.runId),
        isNotNull(issues.projectId),
      ),
    )
    .orderBy(activityLog.runId, issues.projectId, desc(activityLog.createdAt))
    .as("run_project_links");
}

function mergeSlices(
  dimension: SpendRollupDimension,
  inferenceRows: LedgerSlice[],
  platformRows: LedgerSlice[],
): SpendRollup[] {
  const byId = new Map<string, LedgerSlice>();

  for (const row of inferenceRows) {
    byId.set(row.id, { ...row });
  }

  for (const row of platformRows) {
    const existing = byId.get(row.id);
    if (existing) {
      existing.platformCents += row.platformCents;
      existing.runtimeSeconds += row.runtimeSeconds;
    } else {
      byId.set(row.id, { ...row, inferenceCents: 0, tokenCount: 0 });
    }
  }

  return [...byId.values()]
    .map((row) => ({
      id: row.id,
      name: row.name,
      dimension,
      inferenceCents: row.inferenceCents,
      platformCents: row.platformCents,
      totalCents: row.inferenceCents + row.platformCents,
      tokenCount: row.tokenCount,
      runtimeSeconds: row.runtimeSeconds,
    }))
    .sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name));
}

function rollupTotals(rows: SpendRollup[]): Pick<
  SpendRollup,
  "inferenceCents" | "platformCents" | "totalCents" | "tokenCount" | "runtimeSeconds"
> {
  return rows.reduce(
    (acc, row) => ({
      inferenceCents: acc.inferenceCents + row.inferenceCents,
      platformCents: acc.platformCents + row.platformCents,
      totalCents: acc.totalCents + row.totalCents,
      tokenCount: acc.tokenCount + row.tokenCount,
      runtimeSeconds: acc.runtimeSeconds + row.runtimeSeconds,
    }),
    {
      inferenceCents: 0,
      platformCents: 0,
      totalCents: 0,
      tokenCount: 0,
      runtimeSeconds: 0,
    },
  );
}

export function spendRollupService(db: Db) {
  const platformDebitExpr = sql<number>`coalesce(sum(case when ${financeEvents.direction} = 'debit' then ${financeEvents.amountCents} else 0 end), 0)::double precision`;
  const platformCreditExpr = sql<number>`coalesce(sum(case when ${financeEvents.direction} = 'credit' then ${financeEvents.amountCents} else 0 end), 0)::double precision`;
  const platformNetExpr = sql<number>`(${platformDebitExpr} - ${platformCreditExpr})::double precision`;
  const runtimeSecondsExpr = sql<number>`coalesce(sum(case when ${financeEvents.unit} = 'runtime_seconds' then coalesce(${financeEvents.quantity}, 0) else 0 end), 0)::double precision`;
  const tokenCountExpr = sql<number>`coalesce(sum(${costEvents.inputTokens} + ${costEvents.cachedInputTokens} + ${costEvents.outputTokens}), 0)::double precision`;

  function costRangeConditions(companyId: string, range?: SpendRollupDateRange) {
    const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
    if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
    if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));
    return conditions;
  }

  function financeRangeConditions(companyId: string, range?: SpendRollupDateRange) {
    const conditions: ReturnType<typeof eq>[] = [eq(financeEvents.companyId, companyId)];
    if (range?.from) conditions.push(gte(financeEvents.occurredAt, range.from));
    if (range?.to) conditions.push(lte(financeEvents.occurredAt, range.to));
    return conditions;
  }

  async function inferenceByProject(companyId: string, range?: SpendRollupDateRange, projectId?: string) {
    const runProjectLinks = buildRunProjectLinksSubquery(db, companyId);
    const effectiveProjectId = sql<string>`coalesce(${costEvents.projectId}, ${runProjectLinks.projectId})`;
    const baseConditions = costRangeConditions(companyId, range);

    if (projectId) {
      const rows = await db
        .select({
          id: effectiveProjectId,
          name: projects.name,
          inferenceCents: sumAsNumber(costEvents.costCents),
          tokenCount: tokenCountExpr,
        })
        .from(costEvents)
        .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
        .innerJoin(projects, sql`${projects.id} = ${effectiveProjectId}`)
        .where(and(...baseConditions, sql`${effectiveProjectId} is not null`, eq(effectiveProjectId, projectId)))
        .groupBy(effectiveProjectId, projects.name);

      return rows.map((row) => ({
        id: String(row.id),
        name: row.name ?? String(row.id),
        inferenceCents: Number(row.inferenceCents ?? 0),
        platformCents: 0,
        tokenCount: Number(row.tokenCount ?? 0),
        runtimeSeconds: 0,
      }));
    }

    // Company-wide breakdown: every cost event must land in exactly one bucket so the
    // per-project rows sum to the true company total. Events that cannot be resolved to
    // a project (no direct projectId, no run->issue->project link) land in the
    // "Unattributed" bucket instead of being silently dropped.
    const resolvedRows = await db
      .select({
        id: effectiveProjectId,
        name: projects.name,
        inferenceCents: sumAsNumber(costEvents.costCents),
        tokenCount: tokenCountExpr,
      })
      .from(costEvents)
      .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
      .innerJoin(projects, sql`${projects.id} = ${effectiveProjectId}`)
      .where(and(...baseConditions, sql`${effectiveProjectId} is not null`))
      .groupBy(effectiveProjectId, projects.name);

    const [unattributedRow] = await db
      .select({
        inferenceCents: sumAsNumber(costEvents.costCents),
        tokenCount: tokenCountExpr,
      })
      .from(costEvents)
      .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
      .where(and(...baseConditions, sql`${effectiveProjectId} is null`));

    const mapped = resolvedRows.map((row) => ({
      id: String(row.id),
      name: row.name ?? String(row.id),
      inferenceCents: Number(row.inferenceCents ?? 0),
      platformCents: 0,
      tokenCount: Number(row.tokenCount ?? 0),
      runtimeSeconds: 0,
    }));

    const unattributedInferenceCents = Number(unattributedRow?.inferenceCents ?? 0);
    const unattributedTokenCount = Number(unattributedRow?.tokenCount ?? 0);
    if (unattributedInferenceCents !== 0 || unattributedTokenCount !== 0) {
      mapped.push({
        id: UNATTRIBUTED_PROJECT_ID,
        name: UNATTRIBUTED_PROJECT_NAME,
        inferenceCents: unattributedInferenceCents,
        platformCents: 0,
        tokenCount: unattributedTokenCount,
        runtimeSeconds: 0,
      });
    }

    return mapped;
  }

  async function platformByProject(companyId: string, range?: SpendRollupDateRange, projectId?: string) {
    const runProjectLinks = buildRunProjectLinksSubquery(db, companyId);
    const effectiveProjectId = sql<string>`coalesce(${financeEvents.projectId}, ${runProjectLinks.projectId})`;
    const baseConditions = financeRangeConditions(companyId, range);

    if (projectId) {
      const rows = await db
        .select({
          id: effectiveProjectId,
          name: projects.name,
          platformCents: platformNetExpr,
          runtimeSeconds: runtimeSecondsExpr,
        })
        .from(financeEvents)
        .leftJoin(runProjectLinks, eq(financeEvents.heartbeatRunId, runProjectLinks.runId))
        .innerJoin(projects, sql`${projects.id} = ${effectiveProjectId}`)
        .where(and(...baseConditions, sql`${effectiveProjectId} is not null`, eq(effectiveProjectId, projectId)))
        .groupBy(effectiveProjectId, projects.name);

      return rows.map((row) => ({
        id: String(row.id),
        name: row.name ?? String(row.id),
        inferenceCents: 0,
        platformCents: Number(row.platformCents ?? 0),
        tokenCount: 0,
        runtimeSeconds: Number(row.runtimeSeconds ?? 0),
      }));
    }

    // Company-wide breakdown: same "Unattributed" bucket treatment as inferenceByProject,
    // so platform/runtime spend that can't be tied to a project still counts toward the
    // company total instead of being excluded.
    const resolvedRows = await db
      .select({
        id: effectiveProjectId,
        name: projects.name,
        platformCents: platformNetExpr,
        runtimeSeconds: runtimeSecondsExpr,
      })
      .from(financeEvents)
      .leftJoin(runProjectLinks, eq(financeEvents.heartbeatRunId, runProjectLinks.runId))
      .innerJoin(projects, sql`${projects.id} = ${effectiveProjectId}`)
      .where(and(...baseConditions, sql`${effectiveProjectId} is not null`))
      .groupBy(effectiveProjectId, projects.name);

    const [unattributedRow] = await db
      .select({
        platformCents: platformNetExpr,
        runtimeSeconds: runtimeSecondsExpr,
      })
      .from(financeEvents)
      .leftJoin(runProjectLinks, eq(financeEvents.heartbeatRunId, runProjectLinks.runId))
      .where(and(...baseConditions, sql`${effectiveProjectId} is null`));

    const mapped = resolvedRows.map((row) => ({
      id: String(row.id),
      name: row.name ?? String(row.id),
      inferenceCents: 0,
      platformCents: Number(row.platformCents ?? 0),
      tokenCount: 0,
      runtimeSeconds: Number(row.runtimeSeconds ?? 0),
    }));

    const unattributedPlatformCents = Number(unattributedRow?.platformCents ?? 0);
    const unattributedRuntimeSeconds = Number(unattributedRow?.runtimeSeconds ?? 0);
    if (unattributedPlatformCents !== 0 || unattributedRuntimeSeconds !== 0) {
      mapped.push({
        id: UNATTRIBUTED_PROJECT_ID,
        name: UNATTRIBUTED_PROJECT_NAME,
        inferenceCents: 0,
        platformCents: unattributedPlatformCents,
        tokenCount: 0,
        runtimeSeconds: unattributedRuntimeSeconds,
      });
    }

    return mapped;
  }

  async function inferenceByAgent(
    companyId: string,
    range?: SpendRollupDateRange,
    options: { agentId?: string; projectId?: string } = {},
  ) {
    const runProjectLinks = buildRunProjectLinksSubquery(db, companyId);
    const effectiveProjectId = sql<string | null>`coalesce(${costEvents.projectId}, ${runProjectLinks.projectId})`;
    const conditions = costRangeConditions(companyId, range);
    if (options.agentId) conditions.push(eq(costEvents.agentId, options.agentId));
    if (options.projectId) conditions.push(eq(effectiveProjectId, options.projectId));

    const rows = await db
      .select({
        id: costEvents.agentId,
        name: agents.name,
        inferenceCents: sumAsNumber(costEvents.costCents),
        tokenCount: tokenCountExpr,
      })
      .from(costEvents)
      .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
      .leftJoin(agents, eq(costEvents.agentId, agents.id))
      .where(and(...conditions))
      .groupBy(costEvents.agentId, agents.name);

    return rows.map((row) => ({
      id: String(row.id),
      name: row.name ?? String(row.id),
      inferenceCents: Number(row.inferenceCents ?? 0),
      platformCents: 0,
      tokenCount: Number(row.tokenCount ?? 0),
      runtimeSeconds: 0,
    }));
  }

  async function platformByAgent(
    companyId: string,
    range?: SpendRollupDateRange,
    options: { agentId?: string; projectId?: string } = {},
  ) {
    const runProjectLinks = buildRunProjectLinksSubquery(db, companyId);
    const effectiveProjectId = sql<string | null>`coalesce(${financeEvents.projectId}, ${runProjectLinks.projectId})`;
    const conditions = financeRangeConditions(companyId, range);
    if (options.agentId) conditions.push(eq(financeEvents.agentId, options.agentId));
    if (options.projectId) conditions.push(eq(effectiveProjectId, options.projectId));

    const rows = await db
      .select({
        id: financeEvents.agentId,
        name: agents.name,
        platformCents: platformNetExpr,
        runtimeSeconds: runtimeSecondsExpr,
      })
      .from(financeEvents)
      .leftJoin(runProjectLinks, eq(financeEvents.heartbeatRunId, runProjectLinks.runId))
      .leftJoin(agents, eq(financeEvents.agentId, agents.id))
      .where(and(...conditions, isNotNull(financeEvents.agentId)))
      .groupBy(financeEvents.agentId, agents.name);

    return rows.map((row) => ({
      id: String(row.id),
      name: row.name ?? String(row.id),
      inferenceCents: 0,
      platformCents: Number(row.platformCents ?? 0),
      tokenCount: 0,
      runtimeSeconds: Number(row.runtimeSeconds ?? 0),
    }));
  }

  async function inferenceByExecution(
    companyId: string,
    range?: SpendRollupDateRange,
    heartbeatRunId?: string,
  ) {
    const conditions = [...costRangeConditions(companyId, range), isNotNull(costEvents.heartbeatRunId)];
    if (heartbeatRunId) conditions.push(eq(costEvents.heartbeatRunId, heartbeatRunId));

    const rows = await db
      .select({
        id: costEvents.heartbeatRunId,
        inferenceCents: sumAsNumber(costEvents.costCents),
        tokenCount: tokenCountExpr,
      })
      .from(costEvents)
      .where(and(...conditions))
      .groupBy(costEvents.heartbeatRunId);

    return rows.map((row) => ({
      id: String(row.id),
      name: `Run ${String(row.id).slice(0, 8)}`,
      inferenceCents: Number(row.inferenceCents ?? 0),
      platformCents: 0,
      tokenCount: Number(row.tokenCount ?? 0),
      runtimeSeconds: 0,
    }));
  }

  async function platformByExecution(
    companyId: string,
    range?: SpendRollupDateRange,
    heartbeatRunId?: string,
  ) {
    const conditions = [...financeRangeConditions(companyId, range), isNotNull(financeEvents.heartbeatRunId)];
    if (heartbeatRunId) conditions.push(eq(financeEvents.heartbeatRunId, heartbeatRunId));

    const rows = await db
      .select({
        id: financeEvents.heartbeatRunId,
        platformCents: platformNetExpr,
        runtimeSeconds: runtimeSecondsExpr,
      })
      .from(financeEvents)
      .where(and(...conditions))
      .groupBy(financeEvents.heartbeatRunId);

    return rows.map((row) => ({
      id: String(row.id),
      name: `Run ${String(row.id).slice(0, 8)}`,
      inferenceCents: 0,
      platformCents: Number(row.platformCents ?? 0),
      tokenCount: 0,
      runtimeSeconds: Number(row.runtimeSeconds ?? 0),
    }));
  }

  async function agentSubtreeIds(companyId: string, rootAgentId: string) {
    const result = await db.execute(sql`
      WITH RECURSIVE agent_tree(id) AS (
        SELECT ${rootAgentId}::uuid AS id
        UNION ALL
        SELECT ${agents.id}
        FROM ${agents}
        JOIN agent_tree ON ${agents.reportsTo} = agent_tree.id
        WHERE ${agents.companyId} = ${companyId}
      )
      SELECT id::text AS id FROM agent_tree
    `);
    const rows = asExecuteRows<{ id: string }>(result);
    return rows.map((row) => row.id);
  }

  function asExecuteRows<T>(result: unknown): T[] {
    if (Array.isArray(result)) return result as T[];
    if (
      result &&
      typeof result === "object" &&
      "rows" in result &&
      Array.isArray((result as { rows?: unknown }).rows)
    ) {
      return (result as { rows: T[] }).rows;
    }
    return [];
  }

  return {
    rollup: async (query: SpendRollupQuery): Promise<SpendRollup> => {
      const { companyId, dimension, range, projectId, agentId, heartbeatRunId } = query;

      const company = await db
        .select({ id: companies.id, name: companies.name })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);
      if (!company) throw notFound("Company not found");

      if (dimension === "project" && !projectId) {
        throw badRequest("projectId is required when dimension=project");
      }
      if (dimension === "agentSubtree" && !agentId) {
        throw badRequest("agentId is required when dimension=agentSubtree");
      }
      if (dimension === "execution" && heartbeatRunId) {
        const children = mergeSlices(
          "execution",
          await inferenceByExecution(companyId, range, heartbeatRunId),
          await platformByExecution(companyId, range, heartbeatRunId),
        );
        const totals = rollupTotals(children);
        return {
          id: heartbeatRunId,
          name: `Run ${heartbeatRunId.slice(0, 8)}`,
          dimension,
          ...totals,
          totalCents: totals.inferenceCents + totals.platformCents,
        };
      }

      if (dimension === "company") {
        const children = mergeSlices(
          "project",
          await inferenceByProject(companyId, range),
          await platformByProject(companyId, range),
        );
        const totals = rollupTotals(children);
        return {
          id: companyId,
          name: company.name,
          dimension,
          inferenceCents: totals.inferenceCents,
          platformCents: totals.platformCents,
          totalCents: totals.inferenceCents + totals.platformCents,
          tokenCount: totals.tokenCount,
          runtimeSeconds: totals.runtimeSeconds,
          children,
        };
      }

      if (dimension === "project" && projectId) {
        const project = await db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!project) throw notFound("Project not found");

        const children = mergeSlices(
          "agent",
          await inferenceByAgent(companyId, range, { projectId }),
          await platformByAgent(companyId, range, { projectId }),
        );
        const merged = mergeSlices(
          "project",
          await inferenceByProject(companyId, range, projectId),
          await platformByProject(companyId, range, projectId),
        )[0];

        return {
          id: projectId,
          name: project.name,
          dimension,
          inferenceCents: merged?.inferenceCents ?? 0,
          platformCents: merged?.platformCents ?? 0,
          totalCents: (merged?.inferenceCents ?? 0) + (merged?.platformCents ?? 0),
          tokenCount: merged?.tokenCount ?? 0,
          runtimeSeconds: merged?.runtimeSeconds ?? 0,
          children,
        };
      }

      if (dimension === "agent") {
        if (agentId) {
          const agent = await db
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
            .then((rows) => rows[0] ?? null);
          if (!agent) throw notFound("Agent not found");

          const merged = mergeSlices(
            "agent",
            await inferenceByAgent(companyId, range, { agentId }),
            await platformByAgent(companyId, range, { agentId }),
          )[0];

          const executionChildren = mergeSlices(
            "execution",
            (
              await db
                .select({
                  id: costEvents.heartbeatRunId,
                  inferenceCents: sumAsNumber(costEvents.costCents),
                  tokenCount: tokenCountExpr,
                })
                .from(costEvents)
                .where(
                  and(...costRangeConditions(companyId, range), eq(costEvents.agentId, agentId), isNotNull(costEvents.heartbeatRunId)),
                )
                .groupBy(costEvents.heartbeatRunId)
            ).map((row) => ({
              id: String(row.id),
              name: `Run ${String(row.id).slice(0, 8)}`,
              inferenceCents: Number(row.inferenceCents ?? 0),
              platformCents: 0,
              tokenCount: Number(row.tokenCount ?? 0),
              runtimeSeconds: 0,
            })),
            (
              await db
                .select({
                  id: financeEvents.heartbeatRunId,
                  platformCents: platformNetExpr,
                  runtimeSeconds: runtimeSecondsExpr,
                })
                .from(financeEvents)
                .where(
                  and(...financeRangeConditions(companyId, range), eq(financeEvents.agentId, agentId), isNotNull(financeEvents.heartbeatRunId)),
                )
                .groupBy(financeEvents.heartbeatRunId)
            ).map((row) => ({
              id: String(row.id),
              name: `Run ${String(row.id).slice(0, 8)}`,
              inferenceCents: 0,
              platformCents: Number(row.platformCents ?? 0),
              tokenCount: 0,
              runtimeSeconds: Number(row.runtimeSeconds ?? 0),
            })),
          );

          return {
            id: agentId,
            name: agent.name,
            dimension,
            inferenceCents: merged?.inferenceCents ?? 0,
            platformCents: merged?.platformCents ?? 0,
            totalCents: (merged?.inferenceCents ?? 0) + (merged?.platformCents ?? 0),
            tokenCount: merged?.tokenCount ?? 0,
            runtimeSeconds: merged?.runtimeSeconds ?? 0,
            children: executionChildren,
          };
        }

        const children = mergeSlices(
          "agent",
          await inferenceByAgent(companyId, range, { projectId }),
          await platformByAgent(companyId, range, { projectId }),
        );
        const totals = rollupTotals(children);
        return {
          id: companyId,
          name: company.name,
          dimension,
          inferenceCents: totals.inferenceCents,
          platformCents: totals.platformCents,
          totalCents: totals.inferenceCents + totals.platformCents,
          tokenCount: totals.tokenCount,
          runtimeSeconds: totals.runtimeSeconds,
          children,
        };
      }

      if (dimension === "agentSubtree" && agentId) {
        const subtreeIds = await agentSubtreeIds(companyId, agentId);
        const rootAgent = await db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!rootAgent) throw notFound("Agent not found");

        const inferenceRows = await db
          .select({
            id: costEvents.agentId,
            name: agents.name,
            inferenceCents: sumAsNumber(costEvents.costCents),
            tokenCount: tokenCountExpr,
          })
          .from(costEvents)
          .leftJoin(agents, eq(costEvents.agentId, agents.id))
          .where(and(...costRangeConditions(companyId, range), inArray(costEvents.agentId, subtreeIds)))
          .groupBy(costEvents.agentId, agents.name);

        const platformRows = await db
          .select({
            id: financeEvents.agentId,
            name: agents.name,
            platformCents: platformNetExpr,
            runtimeSeconds: runtimeSecondsExpr,
          })
          .from(financeEvents)
          .leftJoin(agents, eq(financeEvents.agentId, agents.id))
          .where(and(...financeRangeConditions(companyId, range), inArray(financeEvents.agentId, subtreeIds)))
          .groupBy(financeEvents.agentId, agents.name);

        const children = mergeSlices(
          "agent",
          inferenceRows.map((row) => ({
            id: String(row.id),
            name: row.name ?? String(row.id),
            inferenceCents: Number(row.inferenceCents ?? 0),
            platformCents: 0,
            tokenCount: Number(row.tokenCount ?? 0),
            runtimeSeconds: 0,
          })),
          platformRows.map((row) => ({
            id: String(row.id),
            name: row.name ?? String(row.id),
            inferenceCents: 0,
            platformCents: Number(row.platformCents ?? 0),
            tokenCount: 0,
            runtimeSeconds: Number(row.runtimeSeconds ?? 0),
          })),
        );
        const totals = rollupTotals(children);
        return {
          id: agentId,
          name: rootAgent.name,
          dimension,
          inferenceCents: totals.inferenceCents,
          platformCents: totals.platformCents,
          totalCents: totals.inferenceCents + totals.platformCents,
          tokenCount: totals.tokenCount,
          runtimeSeconds: totals.runtimeSeconds,
          children,
        };
      }

      if (dimension === "execution") {
        const children = mergeSlices(
          "execution",
          await inferenceByExecution(companyId, range),
          await platformByExecution(companyId, range),
        );
        const totals = rollupTotals(children);
        return {
          id: companyId,
          name: company.name,
          dimension,
          inferenceCents: totals.inferenceCents,
          platformCents: totals.platformCents,
          totalCents: totals.inferenceCents + totals.platformCents,
          tokenCount: totals.tokenCount,
          runtimeSeconds: totals.runtimeSeconds,
          children,
        };
      }

      throw badRequest(`Unsupported dimension: ${dimension}`);
    },
  };
}
