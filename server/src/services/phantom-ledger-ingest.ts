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

export type PhantomRunLedger = {
  executionId?: string;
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

  if (financeEvents.length === 0) {
    return null;
  }

  return {
    ...(typeof ledger.executionId === "string" ? { executionId: ledger.executionId } : {}),
    financeEvents,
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

export type IngestPhantomLedgerFinanceEventsInput = {
  companyId: string;
  agentId: string;
  heartbeatRunId: string;
  issueId?: string | null;
  projectId?: string | null;
  executionAdapterType?: string | null;
  phantomExecutionId?: string | null;
  financeEvents: PhantomFinanceEventDraft[];
  occurredAt: Date;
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

/** Persist platform finance drafts from Phantom adapter ledger into finance_events. */
export async function ingestPhantomLedgerFinanceEvents(
  finance: FinanceServiceLike,
  input: IngestPhantomLedgerFinanceEventsInput,
): Promise<number> {
  let created = 0;

  for (const draft of input.financeEvents) {
    const amountCents = Math.max(0, Math.round(draft.amountCents));
    const quantity =
      typeof draft.quantity === "number" && Number.isFinite(draft.quantity)
        ? Math.round(draft.quantity)
        : null;

    if (amountCents <= 0 && quantity == null && !draft.estimated) {
      continue;
    }

    await finance.createEvent(input.companyId, {
      agentId: input.agentId,
      heartbeatRunId: input.heartbeatRunId,
      issueId: input.issueId ?? null,
      projectId: input.projectId ?? null,
      eventKind: draft.eventKind,
      biller: draft.biller,
      provider: draft.provider ?? null,
      executionAdapterType: input.executionAdapterType ?? null,
      quantity,
      unit: draft.unit ?? null,
      amountCents,
      estimated: draft.estimated,
      description: draft.description ?? null,
      occurredAt: input.occurredAt,
      metadataJson: input.phantomExecutionId
        ? { phantomExecutionId: input.phantomExecutionId }
        : null,
    });
    created += 1;
  }

  return created;
}
