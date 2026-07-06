import { describe, expect, it } from "vitest";
import {
  computeHeartbeatDurationMs,
  isCogsMetricsEnabled,
  recordHeartbeatDuration,
  renderCogsMetrics,
} from "./cogs-metrics.js";
import { PrometheusRegistry } from "./prometheus-registry.js";

describe("prometheus-registry", () => {
  it("renders counters and histograms in text exposition format", () => {
    const registry = new PrometheusRegistry();
    const counter = registry.counter("paperclip_test_total", "test counter");
    const histogram = registry.histogram("paperclip_test_duration_ms", "test histogram");
    counter.inc({ company_id: "co-1" });
    histogram.observe({ company_id: "co-1", wake_reason: "issue_assigned" }, 125);

    const body = registry.render();
    expect(body).toContain("# TYPE paperclip_test_total counter");
    expect(body).toContain('paperclip_test_total{company_id="co-1"} 1');
    expect(body).toContain("# TYPE paperclip_test_duration_ms histogram");
    expect(body).toContain('paperclip_test_duration_ms_bucket{company_id="co-1",le="250",wake_reason="issue_assigned"} 1');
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
