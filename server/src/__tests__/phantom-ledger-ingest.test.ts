import { describe, expect, it, vi } from "vitest";
import {
  ingestPhantomLedgerCostEvents,
  ingestPhantomLedgerFinanceEvents,
  readPhantomLedgerFromResultJson,
} from "../services/phantom-ledger-ingest.ts";

describe("readPhantomLedgerFromResultJson", () => {
  it("reads finance event drafts from phantom_ledger", () => {
    const ledger = readPhantomLedgerFromResultJson({
      phantom_ledger: {
        executionId: "exec-1",
        financeEvents: [
          {
            eventKind: "provisioned_capacity_charge",
            biller: "phantom",
            provider: "aws",
            amountCents: 0,
            quantity: 45,
            unit: "runtime_seconds",
            estimated: true,
            description: "Phantom platform compute (burst, cold start)",
          },
        ],
      },
    });

    expect(ledger).toEqual({
      executionId: "exec-1",
      financeEvents: [
        expect.objectContaining({
          eventKind: "provisioned_capacity_charge",
          quantity: 45,
        }),
      ],
    });
  });

  it("reads cost event drafts from phantom_ledger", () => {
    const ledger = readPhantomLedgerFromResultJson({
      phantom_ledger: {
        executionId: "exec-2",
        costEvent: {
          provider: "anthropic",
          biller: "anthropic",
          billingType: "metered_api",
          model: "claude-sonnet-4-20250514",
          inputTokens: 8029,
          cachedInputTokens: 0,
          outputTokens: 136,
          costCents: 26,
          estimated: true,
        },
      },
    });

    expect(ledger).toMatchObject({
      executionId: "exec-2",
      costEvent: {
        provider: "anthropic",
        costCents: 26,
        estimated: true,
      },
    });
  });

  it("returns null when phantom_ledger is missing or empty", () => {
    expect(readPhantomLedgerFromResultJson({})).toBeNull();
    expect(readPhantomLedgerFromResultJson({ phantom_ledger: { financeEvents: [] } })).toBeNull();
  });
});

describe("ingestPhantomLedgerFinanceEvents", () => {
  it("writes finance_events rows via financeService.createEvent", async () => {
    const createEvent = vi.fn().mockResolvedValue({ id: "fin-1" });
    const occurredAt = new Date("2026-07-08T12:00:00.000Z");

    const created = await ingestPhantomLedgerFinanceEvents(
      { createEvent },
      {
        companyId: "company-1",
        agentId: "agent-1",
        heartbeatRunId: "run-1",
        issueId: "issue-1",
        executionAdapterType: "phantom_agent",
        phantomExecutionId: "exec-1",
        occurredAt,
        financeEvents: [
          {
            eventKind: "provisioned_capacity_charge",
            biller: "phantom",
            provider: "aws",
            amountCents: 0,
            quantity: 45,
            unit: "runtime_seconds",
            estimated: true,
            description: "Phantom platform compute (burst, cold start)",
          },
        ],
      },
    );

    expect(created).toEqual([{ id: "fin-1", quantity: 45, unit: "runtime_seconds" }]);
    expect(createEvent).toHaveBeenCalledWith("company-1", {
      agentId: "agent-1",
      heartbeatRunId: "run-1",
      issueId: "issue-1",
      projectId: null,
      eventKind: "provisioned_capacity_charge",
      biller: "phantom",
      provider: "aws",
      executionAdapterType: "phantom_agent",
      quantity: 45,
      unit: "runtime_seconds",
      amountCents: 0,
      estimated: true,
      description: "Phantom platform compute (burst, cold start)",
      occurredAt,
      metadataJson: { phantomExecutionId: "exec-1" },
    });
  });

  it("skips drafts with no amount and no quantity", async () => {
    const createEvent = vi.fn();
    const created = await ingestPhantomLedgerFinanceEvents(
      { createEvent },
      {
        companyId: "company-1",
        agentId: "agent-1",
        heartbeatRunId: "run-1",
        occurredAt: new Date(),
        financeEvents: [
          {
            eventKind: "platform_fee",
            biller: "phantom",
            provider: null,
            amountCents: 0,
            quantity: null,
            unit: null,
            estimated: false,
            description: null,
          },
        ],
      },
    );

    expect(created).toEqual([]);
    expect(createEvent).not.toHaveBeenCalled();
  });

  it("ingests estimated cold-start drafts with zero amount and no quantity", async () => {
    const createEvent = vi.fn().mockResolvedValue({ id: "fin-2" });
    const occurredAt = new Date("2026-07-09T00:00:00.000Z");

    const created = await ingestPhantomLedgerFinanceEvents(
      { createEvent },
      {
        companyId: "company-1",
        agentId: "agent-1",
        heartbeatRunId: "run-2",
        occurredAt,
        financeEvents: [
          {
            eventKind: "provisioned_capacity_charge",
            biller: "phantom",
            provider: "aws",
            amountCents: 0,
            quantity: null,
            unit: null,
            estimated: true,
            description: "Phantom platform compute (burst, cold start)",
          },
        ],
      },
    );

    expect(created).toEqual([{ id: "fin-2", quantity: null, unit: null }]);
    expect(createEvent).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        amountCents: 0,
        estimated: true,
        quantity: null,
      }),
    );
  });
});

describe("ingestPhantomLedgerCostEvents", () => {
  it("writes cost_events rows via costService.createEvent", async () => {
    const createEvent = vi.fn().mockResolvedValue({ id: "cost-1" });
    const occurredAt = new Date("2026-07-09T03:21:48.441Z");

    const created = await ingestPhantomLedgerCostEvents(
      { createEvent },
      {
        companyId: "company-1",
        agentId: "agent-1",
        heartbeatRunId: "run-1",
        issueId: "issue-1",
        projectId: "project-1",
        phantomExecutionId: "exec-1",
        occurredAt,
        costEvent: {
          provider: "anthropic",
          biller: "anthropic",
          billingType: "metered_api",
          model: "claude-sonnet-4-6",
          inputTokens: 8029,
          cachedInputTokens: 0,
          outputTokens: 136,
          costCents: 26,
          estimated: true,
        },
      },
    );

    expect(created).toBe(1);
    expect(createEvent).toHaveBeenCalledWith("company-1", {
      heartbeatRunId: "run-1",
      agentId: "agent-1",
      issueId: "issue-1",
      projectId: "project-1",
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-sonnet-4-6",
      inputTokens: 8029,
      cachedInputTokens: 0,
      outputTokens: 136,
      costCents: 26,
      occurredAt,
    });
  });
});
