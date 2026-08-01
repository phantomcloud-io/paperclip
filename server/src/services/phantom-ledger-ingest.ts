import type { AdapterBillingType } from "@paperclipai/adapter-utils";
import { parseObject } from "../adapters/utils.js";

/** Draft row emitted by @phantomagent/adapter-core mapReceiptsToLedger(). */
export type PhantomFinanceEventDraft = {
  eventKind: string;
  biller: string;
  provider: string | null;
  amountCents: number;
  quantity: number | null;
  unit: string | null;
  estimated: boolean;
  description: string | null;
};

export type PhantomCostEventDraft = {
  provider: string;
  biller: string;
  billingType: AdapterBillingType;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costCents: number;
  estimated?: boolean;
};

export type PhantomRunLedger = {
  executionId?: string;
  costEvent?: PhantomCostEventDraft | null;
  financeEvents?: PhantomFinanceEventDraft[];
};

export function readPhantomLedgerFromResultJson(resultJson: unknown): PhantomRunLedger | null {
  const record = parseObject(resultJson);
  const raw = record.phantom_ledger;
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const ledger = raw as PhantomRunLedger;
  const financeEvents = Array.isArray(ledger.financeEvents)
    ? ledger.financeEvents.filter(isFinanceEventDraft)
    : [];
  const costEvent = isCostEventDraft(ledger.costEvent) ? ledger.costEvent : null;

  if (financeEvents.length === 0 && costEvent == null) {
    return null;
  }

  return {
    ...(typeof ledger.executionId === "string" ? { executionId: ledger.executionId } : {}),
    ...(costEvent ? { costEvent } : {}),
    ...(financeEvents.length > 0 ? { financeEvents } : {}),
  };
}

function isFinanceEventDraft(value: unknown): value is PhantomFinanceEventDraft {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as PhantomFinanceEventDraft;
  return (
    typeof row.eventKind === "string" &&
    row.eventKind.trim().length > 0 &&
    typeof row.biller === "string" &&
    row.biller.trim().length > 0 &&
    typeof row.amountCents === "number" &&
    Number.isFinite(row.amountCents) &&
    typeof row.estimated === "boolean"
  );
}

function isCostEventDraft(value: unknown): value is PhantomCostEventDraft {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as PhantomCostEventDraft;
  return (
    typeof row.provider === "string" &&
    row.provider.trim().length > 0 &&
    typeof row.biller === "string" &&
    row.biller.trim().length > 0 &&
    typeof row.billingType === "string" &&
    row.billingType.trim().length > 0 &&
    typeof row.model === "string" &&
    row.model.trim().length > 0 &&
    typeof row.inputTokens === "number" &&
    Number.isFinite(row.inputTokens) &&
    typeof row.cachedInputTokens === "number" &&
    Number.isFinite(row.cachedInputTokens) &&
    typeof row.outputTokens === "number" &&
    Number.isFinite(row.outputTokens) &&
    typeof row.costCents === "number" &&
    Number.isFinite(row.costCents)
  );
}

export type IngestPhantomLedgerScope = {
  companyId: string;
  agentId: string;
  heartbeatRunId: string;
  issueId?: string | null;
  projectId?: string | null;
  executionAdapterType?: string | null;
  phantomExecutionId?: string | null;
  occurredAt: Date;
};

export type IngestedFinanceEvent = {
  id: string;
  quantity: number | null;
  unit: string | null;
};

type FinanceServiceLike = {
  createEvent: (
    companyId: string,
    data: {
      agentId: string;
      heartbeatRunId: string;
      issueId?: string | null;
      projectId?: string | null;
      eventKind: string;
      biller: string;
      provider?: string | null;
      executionAdapterType?: string | null;
      quantity?: number | null;
      unit?: string | null;
      amountCents: number;
      estimated?: boolean;
      description?: string | null;
      occurredAt: Date;
      metadataJson?: Record<string, unknown> | null;
    },
  ) => Promise<unknown>;
};

function financeEventId(created: unknown): string | null {
  if (created == null || typeof created !== "object" || Array.isArray(created)) return null;
  const id = (created as { id?: unknown }).id;
  return typeof id === "string" && id.trim().length > 0 ? id : null;
}

type CostServiceLike = {
  createEvent: (
    companyId: string,
    data: {
      heartbeatRunId: string;
      agentId: string;
      issueId?: string | null;
      projectId?: string | null;
      provider: string;
      biller: string;
      billingType: string;
      model: string;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      costCents: number;
      occurredAt: Date;
    },
  ) => Promise<unknown>;
};

/** Persist platform finance drafts from Phantom adapter ledger into finance_events. */
export async function ingestPhantomLedgerFinanceEvents(
  finance: FinanceServiceLike,
  input: IngestPhantomLedgerScope & { financeEvents: PhantomFinanceEventDraft[] },
): Promise<IngestedFinanceEvent[]> {
  const created: IngestedFinanceEvent[] = [];

  for (const draft of input.financeEvents) {
    const amountCents = Math.max(0, Math.round(draft.amountCents));
    const quantity =
      typeof draft.quantity === "number" && Number.isFinite(draft.quantity)
        ? Math.round(draft.quantity)
        : null;
    const unit = draft.unit ?? null;

    if (amountCents <= 0 && quantity == null && !draft.estimated) {
      continue;
    }

    const row = await finance.createEvent(input.companyId, {
      agentId: input.agentId,
      heartbeatRunId: input.heartbeatRunId,
      issueId: input.issueId ?? null,
      projectId: input.projectId ?? null,
      eventKind: draft.eventKind,
      biller: draft.biller,
      provider: draft.provider ?? null,
      executionAdapterType: input.executionAdapterType ?? null,
      quantity,
      unit,
      amountCents,
      estimated: draft.estimated,
      description: draft.description ?? null,
      occurredAt: input.occurredAt,
      metadataJson: input.phantomExecutionId
        ? { phantomExecutionId: input.phantomExecutionId }
        : null,
    });
    const id = financeEventId(row);
    if (id) {
      created.push({ id, quantity, unit });
    }
  }

  return created;
}

/** Persist inference cost drafts from Phantom adapter ledger into cost_events. */
export async function ingestPhantomLedgerCostEvents(
  costs: CostServiceLike,
  input: IngestPhantomLedgerScope & { costEvent: PhantomCostEventDraft },
): Promise<number> {
  const draft = input.costEvent;
  const inputTokens = Math.max(0, Math.round(draft.inputTokens));
  const outputTokens = Math.max(0, Math.round(draft.outputTokens));
  const cachedInputTokens = Math.max(0, Math.round(draft.cachedInputTokens));
  const costCents = Math.max(0, Math.round(draft.costCents));
  const hasUsage = inputTokens > 0 || outputTokens > 0 || cachedInputTokens > 0;

  if (costCents <= 0 && !hasUsage) {
    return 0;
  }

  await costs.createEvent(input.companyId, {
    heartbeatRunId: input.heartbeatRunId,
    agentId: input.agentId,
    issueId: input.issueId ?? null,
    projectId: input.projectId ?? null,
    provider: draft.provider,
    biller: draft.biller,
    billingType: draft.billingType,
    model: draft.model,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costCents,
    occurredAt: input.occurredAt,
  });

  return 1;
}
