import { describe, expect, it } from "vitest";
import {
  computeHeartbeatDurationMs,
  isCogsMetricsEnabled,
  recordHeartbeatDuration,
  renderCogsMetrics,
  setAgentSlotsGauge,
  setDbBytesGauge,
  setGovernanceEventsTotal,
  snapshotCompanyCogsMetrics,
} from "../metrics/cogs-metrics.js";
import { PrometheusRegistry } from "../metrics/prometheus-registry.js";
import { estimateMarginalInfrastructureCogsCents } from "../services/cogs-usage.js";

describe("prometheus-registry", () => {
  it("renders counters and histograms in text exposition format", () => {
    const registry = new PrometheusRegistry();
    const counter = registry.counter("paperclip_test_total", "test counter");
    const histogram = registry.histogram("paperclip_test_duration_ms", "test histogram");
    counter.inc({ company_id: "co-1" });
    counter.set({ company_id: "co-1" }, 7);
    histogram.observe({ company_id: "co-1", wake_reason: "issue_assigned" }, 125);

    const body = registry.render();
    expect(body).toContain("# TYPE paperclip_test_total counter");
    expect(body).toContain('paperclip_test_total{company_id="co-1"} 7');
    expect(body).toContain("# TYPE paperclip_test_duration_ms histogram");
    expect(body).toContain('paperclip_test_duration_ms_bucket{company_id="co-1",wake_reason="issue_assigned",le="250"} 1');
  });

  it("snapshots gauge values by label set", () => {
    const registry = new PrometheusRegistry();
    const gauge = registry.gauge("paperclip_test_gauge", "test gauge");
    gauge.set({ company_id: "co-1", status: "idle" }, 3);
    expect(gauge.snapshot()).toEqual([
      { labels: { company_id: "co-1", status: "idle" }, value: 3 },
    ]);
  });
});

describe("cogs-metrics", () => {
  it("computes heartbeat duration using executionLockedAt when present", () => {
    const duration = computeHeartbeatDurationMs({
      createdAt: "2026-07-06T10:00:00.000Z",
      startedAt: "2026-07-06T10:00:01.000Z",
      finishedAt: "2026-07-06T10:00:10.000Z",
      contextSnapshot: {
        executionLockedAt: "2026-07-06T10:00:05.000Z",
      },
    });
    expect(duration).toBe(5000);
  });

  it("records heartbeat duration into rendered metrics", () => {
    const previous = process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    process.env.PAPERCLIP_COGS_METRICS_ENABLED = "true";
    try {
      recordHeartbeatDuration({
        companyId: "company-a",
        agentId: "agent-a",
        wakeReason: "issue_assigned",
        durationMs: 321,
      });
      const body = renderCogsMetrics();
      expect(body).toContain("paperclip_heartbeat_duration_ms_count");
      expect(body).toContain('company_id="company-a"');
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
      else process.env.PAPERCLIP_COGS_METRICS_ENABLED = previous;
    }
  });

  it("snapshots company-scoped gauge families", () => {
    const previous = process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    process.env.PAPERCLIP_COGS_METRICS_ENABLED = "true";
    try {
      setDbBytesGauge({ companyId: "company-a", table: "issues", bytes: 1024 });
      setAgentSlotsGauge({ companyId: "company-a", status: "idle", count: 2 });
      setAgentSlotsGauge({ companyId: "company-a", status: "running", count: 1 });
      setDbBytesGauge({ companyId: "company-b", table: "issues", bytes: 2048 });

      const snapshot = snapshotCompanyCogsMetrics("company-a");
      expect(snapshot.dbBytes.total).toBe(1024);
      expect(snapshot.dbBytes.byTable.issues).toBe(1024);
      expect(snapshot.agentSlotsActive.total).toBe(3);
      expect(snapshot.agentSlotsActive.byStatus.idle).toBe(2);
      expect(snapshot.agentSlotsActive.byStatus.running).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
      else process.env.PAPERCLIP_COGS_METRICS_ENABLED = previous;
    }
  });

  it("renders governance approval totals and running agent slot labels", () => {
    const previous = process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    process.env.PAPERCLIP_COGS_METRICS_ENABLED = "true";
    try {
      setGovernanceEventsTotal({
        companyId: "company-a",
        eventType: "approval",
        total: 2,
      });
      setAgentSlotsGauge({ companyId: "company-a", status: "idle", count: 15 });
      setAgentSlotsGauge({ companyId: "company-a", status: "running", count: 5 });

      const body = renderCogsMetrics();
      expect(body).toContain('paperclip_governance_events_total{company_id="company-a",event_type="approval"} 2');
      expect(body).toContain('paperclip_agent_slots_active{company_id="company-a",status="running"} 5');
      expect(body).toContain('paperclip_agent_slots_active{company_id="company-a",status="idle"} 15');
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
      else process.env.PAPERCLIP_COGS_METRICS_ENABLED = previous;
    }
  });

  it("defaults metrics to enabled", () => {
    const previous = process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    try {
      expect(isCogsMetricsEnabled()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
      else process.env.PAPERCLIP_COGS_METRICS_ENABLED = previous;
    }
  });
});

describe("cogs-usage estimation", () => {
  it("estimates marginal infrastructure COGS from metering inputs", () => {
    const cents = estimateMarginalInfrastructureCogsCents({
      heartbeatSumMs: 7_200_000,
      dbBytesTotal: 1024 ** 3,
      s3BytesTotal: 0,
      agentSlotsTotal: 2,
      governanceEventsDelta: 4,
      orphanWorkspacesTotal: 1,
    });
    expect(cents).toBe(300 + 1 + 15 + 50 + 4 + 50);
  });
});
