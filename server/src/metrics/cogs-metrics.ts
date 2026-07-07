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

export type CogsMetricsCollector = ReturnType<typeof createCogsMetricsCollector>;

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

    for (const row of asExecuteRows<{
      company_id: string;
      status: string;
      slot_count: string | number;
    }>(rows)) {
      setAgentSlotsGauge({
        companyId: row.company_id,
        status: row.status,
        count: Number(row.slot_count ?? 0),
      });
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
