import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { PrometheusRegistry } from "./prometheus-registry.js";

export type GovernanceEventType =
  | "approval"
  | "interaction"
  | "execution_stage"
  | "board_confirmation";

export type OrphanWorkspaceClassification =
  | "expected"
  | "expected_replacement"
  | "active_execution"
  | "scaling_inventory"
  | "orphan"
  | "ghost"
  | "stale";

const registry = new PrometheusRegistry();

export const heartbeatDurationMs = registry.histogram(
  "paperclip_heartbeat_duration_ms",
  "Wall-clock heartbeat duration in milliseconds per company/agent/wake reason",
);

export const dbBytes = registry.gauge(
  "paperclip_db_bytes",
  "Estimated PostgreSQL storage bytes attributed per company and table",
);

export const s3Bytes = registry.gauge(
  "paperclip_s3_bytes",
  "Object storage bytes attributed per company and bucket prefix",
);

export const governanceEventsTotal = registry.counter(
  "paperclip_governance_events_total",
  "Governance events attributed per company and event type",
);

export const agentSlotsActive = registry.gauge(
  "paperclip_agent_slots_active",
  "Active agent slots per company and status",
);

export const orphanExecutionWorkspaces = registry.gauge(
  "paperclip_orphan_execution_workspaces",
  "Execution workspaces classified for cost-protection reconciliation",
);

export function isCogsMetricsEnabled(): boolean {
  const raw = process.env.PAPERCLIP_COGS_METRICS_ENABLED?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return true;
}

export function renderCogsMetrics(): string {
  return registry.render();
}

export function recordHeartbeatDuration(input: {
  companyId: string;
  agentId: string;
  wakeReason: string;
  durationMs: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  heartbeatDurationMs.observe(
    {
      company_id: input.companyId,
      agent_id: input.agentId,
      wake_reason: input.wakeReason || "unknown",
    },
    Math.max(0, input.durationMs),
  );
}

export function incrementGovernanceEvent(input: {
  companyId: string;
  eventType: GovernanceEventType;
}) {
  if (!isCogsMetricsEnabled()) return;
  governanceEventsTotal.inc({
    company_id: input.companyId,
    event_type: input.eventType,
  });
}

export function setGovernanceEventsTotal(input: {
  companyId: string;
  eventType: GovernanceEventType;
  total: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  governanceEventsTotal.set(
    {
      company_id: input.companyId,
      event_type: input.eventType,
    },
    Math.max(0, input.total),
  );
}

export function setDbBytesGauge(input: {
  companyId: string;
  table: string;
  bytes: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  dbBytes.set(
    { company_id: input.companyId, table: input.table },
    Math.max(0, input.bytes),
  );
}

export function setS3BytesGauge(input: {
  companyId: string;
  bucketPrefix: string;
  bytes: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  s3Bytes.set(
    { company_id: input.companyId, bucket_prefix: input.bucketPrefix },
    Math.max(0, input.bytes),
  );
}

export function setAgentSlotsGauge(input: {
  companyId: string;
  status: string;
  count: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  agentSlotsActive.set(
    { company_id: input.companyId, status: input.status },
    Math.max(0, input.count),
  );
}

export function setOrphanExecutionWorkspacesGauge(input: {
  companyId: string;
  classification: OrphanWorkspaceClassification;
  count: number;
}) {
  if (!isCogsMetricsEnabled()) return;
  orphanExecutionWorkspaces.set(
    { company_id: input.companyId, classification: input.classification },
    Math.max(0, input.count),
  );
}

export function computeHeartbeatDurationMs(run: {
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  createdAt: Date | string;
  contextSnapshot: Record<string, unknown> | null;
}): number | null {
  const executionLockedAt = readSnapshotTimestamp(run.contextSnapshot, "executionLockedAt");
  const start = executionLockedAt ?? run.startedAt ?? run.createdAt;
  const end = run.finishedAt;
  if (!start || !end) return null;
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return endMs - startMs;
}

function readSnapshotTimestamp(
  snapshot: Record<string, unknown> | null,
  key: string,
): Date | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const raw = snapshot[key];
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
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

function mapInteractionGovernanceEventType(kind: string): GovernanceEventType {
  if (kind === "request_confirmation" || kind === "request_checkbox_confirmation") {
    return "board_confirmation";
  }
  return "interaction";
}

const AGENT_SLOT_STATUSES = ["running", "idle"] as const;

export type CogsMetricsCollector = ReturnType<typeof createCogsMetricsCollector>;

let activeCollector: CogsMetricsCollector | null = null;

export function setCogsMetricsCollector(collector: CogsMetricsCollector | null) {
  activeCollector = collector;
}

export async function refreshCogsMetrics(db: Db) {
  if (activeCollector) {
    await activeCollector.collectAll();
    return;
  }
  const collector = createCogsMetricsCollector(db);
  await collector.collectAll();
}

export type CompanyCogsMetricSnapshot = {
  heartbeatDurationMs: { count: number; sumMs: number };
  dbBytes: { total: number; byTable: Record<string, number> };
  s3Bytes: { total: number; byPrefix: Record<string, number> };
  governanceEventsTotal: { total: number; byEventType: Record<string, number> };
  agentSlotsActive: { total: number; byStatus: Record<string, number> };
  orphanExecutionWorkspaces: { total: number; byClassification: Record<string, number> };
};

function matchesCompany(labels: Record<string, string>, companyId: string): boolean {
  return labels.company_id === companyId;
}

export function snapshotCompanyCogsMetrics(companyId: string): CompanyCogsMetricSnapshot {
  const heartbeatRows = heartbeatDurationMs.snapshot().filter((row) =>
    matchesCompany(row.labels, companyId),
  );
  const heartbeatCount = heartbeatRows.reduce((sum, row) => sum + row.count, 0);
  const heartbeatSumMs = heartbeatRows.reduce((sum, row) => sum + row.sum, 0);

  const dbByTable: Record<string, number> = {};
  for (const row of dbBytes.snapshot()) {
    if (!matchesCompany(row.labels, companyId)) continue;
    dbByTable[row.labels.table ?? "unknown"] = row.value;
  }

  const s3ByPrefix: Record<string, number> = {};
  for (const row of s3Bytes.snapshot()) {
    if (!matchesCompany(row.labels, companyId)) continue;
    s3ByPrefix[row.labels.bucket_prefix ?? "unknown"] = row.value;
  }

  const governanceByType: Record<string, number> = {};
  for (const row of governanceEventsTotal.snapshot()) {
    if (!matchesCompany(row.labels, companyId)) continue;
    governanceByType[row.labels.event_type ?? "unknown"] = row.value;
  }

  const agentSlotsByStatus: Record<string, number> = {};
  for (const row of agentSlotsActive.snapshot()) {
    if (!matchesCompany(row.labels, companyId)) continue;
    agentSlotsByStatus[row.labels.status ?? "unknown"] = row.value;
  }

  const orphanByClassification: Record<string, number> = {};
  for (const row of orphanExecutionWorkspaces.snapshot()) {
    if (!matchesCompany(row.labels, companyId)) continue;
    orphanByClassification[row.labels.classification ?? "unknown"] = row.value;
  }

  return {
    heartbeatDurationMs: { count: heartbeatCount, sumMs: heartbeatSumMs },
    dbBytes: {
      total: Object.values(dbByTable).reduce((sum, value) => sum + value, 0),
      byTable: dbByTable,
    },
    s3Bytes: {
      total: Object.values(s3ByPrefix).reduce((sum, value) => sum + value, 0),
      byPrefix: s3ByPrefix,
    },
    governanceEventsTotal: {
      total: Object.values(governanceByType).reduce((sum, value) => sum + value, 0),
      byEventType: governanceByType,
    },
    agentSlotsActive: {
      total: Object.values(agentSlotsByStatus).reduce((sum, value) => sum + value, 0),
      byStatus: agentSlotsByStatus,
    },
    orphanExecutionWorkspaces: {
      total: Object.values(orphanByClassification).reduce((sum, value) => sum + value, 0),
      byClassification: orphanByClassification,
    },
  };
}

export function createCogsMetricsCollector(db: Db) {
  let interval: NodeJS.Timeout | null = null;

  async function collectDbBytes() {
    const rows = await db.execute(sql`
      SELECT company_id::text AS company_id, 'issues' AS table_name,
             COALESCE(SUM(pg_column_size(t.*)), 0) AS byte_estimate
      FROM issues t GROUP BY company_id
      UNION ALL
      SELECT company_id::text, 'issue_comments',
             COALESCE(SUM(pg_column_size(t.*)), 0)
      FROM issue_comments t GROUP BY company_id
      UNION ALL
      SELECT company_id::text, 'issue_documents',
             COALESCE(SUM(pg_column_size(t.*)), 0)
      FROM issue_documents t GROUP BY company_id
      UNION ALL
      SELECT company_id::text, 'issue_attachments',
             COALESCE(SUM(pg_column_size(t.*)), 0)
      FROM issue_attachments t GROUP BY company_id
      UNION ALL
      SELECT company_id::text, 'heartbeat_runs',
             COALESCE(SUM(pg_column_size(t.*)), 0)
      FROM heartbeat_runs t GROUP BY company_id
      UNION ALL
      SELECT company_id::text, 'agents',
             COALESCE(SUM(pg_column_size(t.*)), 0)
      FROM agents t GROUP BY company_id
    `);

    for (const row of asExecuteRows<{
      company_id: string;
      table_name: string;
      byte_estimate: string | number;
    }>(rows)) {
      setDbBytesGauge({
        companyId: row.company_id,
        table: row.table_name,
        bytes: Number(row.byte_estimate ?? 0),
      });
    }
  }

  async function collectS3Bytes() {
    const rows = await db.execute(sql`
      SELECT company_id::text AS company_id,
             split_part(object_key, '/', 2) AS bucket_prefix,
             COALESCE(SUM(byte_size), 0) AS byte_total
      FROM assets
      GROUP BY company_id, split_part(object_key, '/', 2)
    `);

    for (const row of asExecuteRows<{
      company_id: string;
      bucket_prefix: string;
      byte_total: string | number;
    }>(rows)) {
      setS3BytesGauge({
        companyId: row.company_id,
        bucketPrefix: row.bucket_prefix || "unknown",
        bytes: Number(row.byte_total ?? 0),
      });
    }
  }

  async function collectAgentSlots() {
    const rows = await db.execute(sql`
      SELECT company_id::text AS company_id,
             status,
             COUNT(*)::bigint AS slot_count
      FROM agents
      WHERE status IN ('running', 'idle')
      GROUP BY company_id, status
    `);

    const countsByCompany = new Map<string, Record<(typeof AGENT_SLOT_STATUSES)[number], number>>();

    for (const row of asExecuteRows<{
      company_id: string;
      status: string;
      slot_count: string | number;
    }>(rows)) {
      const companyId = row.company_id;
      const status = row.status;
      if (status !== "running" && status !== "idle") continue;
      const bucket =
        countsByCompany.get(companyId) ??
        Object.fromEntries(AGENT_SLOT_STATUSES.map((slotStatus) => [slotStatus, 0])) as Record<
          (typeof AGENT_SLOT_STATUSES)[number],
          number
        >;
      bucket[status] = Number(row.slot_count ?? 0);
      countsByCompany.set(companyId, bucket);
    }

    for (const [companyId, counts] of countsByCompany.entries()) {
      for (const status of AGENT_SLOT_STATUSES) {
        setAgentSlotsGauge({
          companyId,
          status,
          count: counts[status] ?? 0,
        });
      }
    }
  }

  async function collectGovernanceEvents() {
    const approvalRows = await db.execute(sql`
      SELECT company_id::text AS company_id,
             COUNT(*)::bigint AS event_count
      FROM approvals
      WHERE status IN ('approved', 'rejected', 'cancelled')
      GROUP BY company_id
    `);

    for (const row of asExecuteRows<{
      company_id: string;
      event_count: string | number;
    }>(approvalRows)) {
      setGovernanceEventsTotal({
        companyId: row.company_id,
        eventType: "approval",
        total: Number(row.event_count ?? 0),
      });
    }

    const interactionRows = await db.execute(sql`
      SELECT company_id::text AS company_id,
             kind,
             COUNT(*)::bigint AS event_count
      FROM issue_thread_interactions
      WHERE status IN ('accepted', 'rejected', 'responded')
      GROUP BY company_id, kind
    `);

    const interactionTotalsByCompany = new Map<
      string,
      Partial<Record<GovernanceEventType, number>>
    >();

    for (const row of asExecuteRows<{
      company_id: string;
      kind: string;
      event_count: string | number;
    }>(interactionRows)) {
      const eventType = mapInteractionGovernanceEventType(row.kind);
      const companyTotals =
        interactionTotalsByCompany.get(row.company_id) ?? {};
      companyTotals[eventType] =
        (companyTotals[eventType] ?? 0) + Number(row.event_count ?? 0);
      interactionTotalsByCompany.set(row.company_id, companyTotals);
    }

    for (const [companyId, totalsByType] of interactionTotalsByCompany.entries()) {
      for (const [eventType, total] of Object.entries(totalsByType) as Array<
        [GovernanceEventType, number]
      >) {
        setGovernanceEventsTotal({ companyId, eventType, total });
      }
    }
  }

  async function collectOrphanExecutionWorkspaces() {
    const activeRows = await db.execute(sql`
      SELECT company_id::text AS company_id,
             source_issue_id::text AS source_issue_id,
             COUNT(*)::bigint AS active_count
      FROM execution_workspaces
      WHERE status IN ('active', 'idle', 'in_review')
      GROUP BY company_id, source_issue_id
    `);

    const countsByCompany = new Map<string, Record<OrphanWorkspaceClassification, number>>();
    const ensure = (companyId: string) => {
      const existing = countsByCompany.get(companyId);
      if (existing) return existing;
      const blank: Record<OrphanWorkspaceClassification, number> = {
        expected: 0,
        expected_replacement: 0,
        active_execution: 0,
        scaling_inventory: 0,
        orphan: 0,
        ghost: 0,
        stale: 0,
      };
      countsByCompany.set(companyId, blank);
      return blank;
    };

    for (const row of asExecuteRows<{
      company_id: string;
      source_issue_id: string | null;
      active_count: string | number;
    }>(activeRows)) {
      const companyId = row.company_id;
      const count = Number(row.active_count ?? 0);
      const bucket = ensure(companyId);
      if (!row.source_issue_id) {
        bucket.ghost += count;
        continue;
      }
      if (count <= 1) {
        bucket.active_execution += count;
        continue;
      }
      bucket.active_execution += 1;
      bucket.expected_replacement += count - 1;
    }

    for (const [companyId, counts] of countsByCompany.entries()) {
      for (const [classification, count] of Object.entries(counts) as Array<
        [OrphanWorkspaceClassification, number]
      >) {
        setOrphanExecutionWorkspacesGauge({ companyId, classification, count });
      }
    }
  }

  async function collectAll() {
    if (!isCogsMetricsEnabled()) return;
    await Promise.all([
      collectDbBytes(),
      collectS3Bytes(),
      collectAgentSlots(),
      collectGovernanceEvents(),
      collectOrphanExecutionWorkspaces(),
    ]);
  }

  return {
    collectAll,
    start(intervalMs = 24 * 60 * 60 * 1000) {
      if (interval) return;
      void collectAll().catch((err) => {
        console.error("[paperclip] COGS metrics collector failed", err);
      });
      interval = setInterval(() => {
        void collectAll().catch((err) => {
          console.error("[paperclip] COGS metrics collector failed", err);
        });
      }, intervalMs);
      interval.unref?.();
    },
    stop() {
      if (!interval) return;
      clearInterval(interval);
      interval = null;
    },
  };
}
