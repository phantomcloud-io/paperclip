/**
 * Track C2 — Judgment pipeline:
 * natural intent → durable Paperclip work → Catalog resolve → durable association.
 *
 * Does NOT construct GCR, call Auth, Face ID, or session takeover grants.
 * Unresolved Catalog results become structured blockers — not conversational guidance.
 */

import type { Db } from "@paperclipai/db";
import { issueService } from "./issues.js";
import { commitmentRecordService } from "./commitment-records.js";
import {
  detectGovernedCapabilityIntent,
  toCatalogResolveRequirement,
  type GovernedCapabilityIntent,
} from "./governed-capability-intent.js";
import {
  attemptPhantomCatalogResolve,
  type CatalogResolveClientResult,
  type CatalogResolveFn,
  type CatalogResolveResult,
} from "./phantom-catalog-resolve.js";
import { logger } from "../middleware/logger.js";

export type GovernedCapabilityWorkDeps = {
  createIssue: (
    companyId: string,
    data: Record<string, unknown>,
  ) => Promise<{
    id: string;
    identifier: string | null;
    assigneeAgentId: string | null;
    status: string;
  }>;
  updateIssue: (
    id: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  createCommitment: (input: {
    companyId: string;
    kind: "capability_invocation";
    idempotencyKey: string;
    originRoomId: string;
    originMessageId: string;
    requestExcerpt: string;
    requestedAt: Date;
  }) => Promise<{ id: string }>;
  linkCommitmentIssue: (
    id: string,
    issueId: string,
    executorAgentId?: string | null,
  ) => Promise<void>;
  transitionCommitment: (
    id: string,
    to: "work_created" | "blocked",
    evidence: {
      refType: string;
      refId: string;
      tier: "verified_result" | "blocker";
      label?: string;
    },
  ) => Promise<unknown>;
  resolveCatalog: CatalogResolveFn;
};

export type GovernedCapabilityWorkInput = {
  db: Db;
  companyId: string;
  roomId: string;
  originMessageId: string;
  utterance: string;
  createdByUserId?: string | null;
  deps?: Partial<GovernedCapabilityWorkDeps>;
  /** Mutation-test seam: when false, skips issue create. */
  createDurableWork?: boolean;
  /** Mutation-test seam: skip Catalog resolve call. */
  callResolver?: boolean;
};

export type GovernedCapabilityWorkResult =
  | {
      outcome: "resolved";
      intent: GovernedCapabilityIntent;
      requirement: ReturnType<typeof toCatalogResolveRequirement>;
      issueId: string;
      issueIdentifier: string | null;
      catalog: CatalogResolveResult;
      prose: string;
    }
  | {
      outcome: "unresolved";
      intent: GovernedCapabilityIntent;
      requirement: ReturnType<typeof toCatalogResolveRequirement>;
      issueId: string | null;
      issueIdentifier: string | null;
      catalog: CatalogResolveResult | null;
      code: string;
      prose: string;
    }
  | {
      outcome: "no_intent";
      prose: null;
    };

function unresolvedProse(code: string, message: string): string {
  return (
    `I filed this as governed work, but Catalog could not resolve the required ` +
    `application/capability (${code}: ${message}). The work is blocked until ` +
    `the tenant Application Catalog can resolve it. I did not fall back to ` +
    `host shortcuts or invent access.`
  );
}

function clientFailureProse(reason: string, detail?: string): string {
  return (
    `I filed durable work for this request, but Catalog resolve is unavailable ` +
    `(${reason}${detail ? `: ${detail}` : ""}). The work is blocked. ` +
    `No host/site-binding fallback was used.`
  );
}

function resolvedProse(title: string, identifier: string | null): string {
  const id = identifier ? ` (${identifier})` : "";
  return (
    `Filed durable work${id}: "${title}". The tenant Application Catalog ` +
    `resolved a VALIDATED/CERTIFIED AuthorizedApplication for the required ` +
    `capabilities. Auth / Need Access has not been requested yet.`
  );
}

function defaultDeps(db: Db): GovernedCapabilityWorkDeps {
  const issues = issueService(db);
  const commitments = commitmentRecordService(db);
  return {
    createIssue: (companyId, data) =>
      issues.create(companyId, data as any),
    updateIssue: (id, data) => issues.update(id, data as any),
    createCommitment: (input) => commitments.create(input),
    linkCommitmentIssue: (id, issueId, executorAgentId) =>
      commitments.linkIssue(id, issueId, executorAgentId),
    transitionCommitment: (id, to, evidence) =>
      commitments.transitionCompletion(id, to, evidence),
    resolveCatalog: attemptPhantomCatalogResolve,
  };
}

/**
 * Run C2 pipeline for a recognized governed-capability utterance.
 */
export async function runGovernedCapabilityWork(
  input: GovernedCapabilityWorkInput,
): Promise<GovernedCapabilityWorkResult> {
  const intent = detectGovernedCapabilityIntent(input.utterance);
  if (!intent) {
    return { outcome: "no_intent", prose: null };
  }

  const requirement = toCatalogResolveRequirement(intent);
  const createWork = input.createDurableWork !== false;
  const callResolver = input.callResolver !== false;
  const deps: GovernedCapabilityWorkDeps = {
    ...defaultDeps(input.db),
    ...input.deps,
  };

  if (!createWork) {
    return {
      outcome: "unresolved",
      intent,
      requirement,
      issueId: null,
      issueIdentifier: null,
      catalog: null,
      code: "DURABLE_WORK_SKIPPED",
      prose:
        "Executable governed-capability intent was recognized, but durable work was not created.",
    };
  }

  const issue = await deps.createIssue(input.companyId, {
    title: intent.title,
    description: [
      intent.description,
      "",
      "## Governed capability requirement",
      "```json",
      JSON.stringify(requirement, null, 2),
      "```",
      "",
      "## Origin",
      `- Conference room: ${input.roomId}`,
      `- Source message: ${input.originMessageId}`,
      "- Track C2: Judgment → Catalog resolve (no Auth/GCR yet)",
    ].join("\n"),
    status: "todo",
    priority: "high",
    createdByUserId: input.createdByUserId ?? undefined,
    originKind: "conference_room_capability",
    originId: input.originMessageId,
    executionPolicy: {
      governedCapability: {
        version: 1,
        requirement,
        utterance: input.utterance,
      },
    },
  });

  const commitment = await deps.createCommitment({
    companyId: input.companyId,
    kind: "capability_invocation",
    idempotencyKey: `capability:${input.companyId}:${input.originMessageId}:${intent.operationHint}`,
    originRoomId: input.roomId,
    originMessageId: input.originMessageId,
    requestExcerpt: input.utterance,
    requestedAt: new Date(),
  });
  await deps.linkCommitmentIssue(
    commitment.id,
    issue.id,
    issue.assigneeAgentId ?? null,
  );
  await deps.transitionCommitment(commitment.id, "work_created", {
    refType: "issue",
    refId: issue.id,
    tier: "verified_result",
    label: issue.identifier ?? "capability work created",
  });

  if (!callResolver) {
    await deps.updateIssue(issue.id, {
      status: "blocked",
      blockedReasonType: "system_error",
      executionState: {
        catalogResolve: {
          status: "unresolved",
          code: "RESOLVER_BYPASSED",
          message: "Catalog resolve was skipped (invalid path)",
        },
      },
    });
    return {
      outcome: "unresolved",
      intent,
      requirement,
      issueId: issue.id,
      issueIdentifier: issue.identifier ?? null,
      catalog: null,
      code: "RESOLVER_BYPASSED",
      prose: unresolvedProse("RESOLVER_BYPASSED", "Catalog resolve was skipped"),
    };
  }

  let clientResult: CatalogResolveClientResult;
  try {
    clientResult = await deps.resolveCatalog({
      db: input.db,
      companyId: input.companyId,
      tenantId: input.companyId,
      application: requirement.application,
      requiredCapabilityClasses: requirement.requiredCapabilityClasses,
      operationHint: requirement.operationHint,
    });
  } catch (err) {
    logger.warn({ err, issueId: issue.id }, "catalog resolve threw");
    clientResult = {
      ok: false,
      reason: "phantom_catalog_resolve_error",
      detail: err instanceof Error ? err.message : "unknown",
    };
  }

  if (!clientResult.ok) {
    const code = clientResult.reason;
    await deps.updateIssue(issue.id, {
      status: "blocked",
      blockedReasonType: "system_error",
      executionState: {
        catalogResolve: {
          status: "unresolved",
          code,
          message: clientResult.detail ?? code,
          clientFailure: true,
        },
      },
    });
    await deps.transitionCommitment(commitment.id, "blocked", {
      refType: "catalog_resolve",
      refId: code,
      tier: "blocker",
      label: code,
    });
    return {
      outcome: "unresolved",
      intent,
      requirement,
      issueId: issue.id,
      issueIdentifier: issue.identifier ?? null,
      catalog: null,
      code,
      prose: clientFailureProse(code, clientResult.detail),
    };
  }

  const catalog = clientResult.result;
  if (catalog.status === "unresolved") {
    await deps.updateIssue(issue.id, {
      status: "blocked",
      blockedReasonType: "external_dependency",
      executionState: {
        catalogResolve: catalog,
      },
    });
    await deps.transitionCommitment(commitment.id, "blocked", {
      refType: "catalog_resolve",
      refId: catalog.code,
      tier: "blocker",
      label: catalog.code,
    });
    return {
      outcome: "unresolved",
      intent,
      requirement,
      issueId: issue.id,
      issueIdentifier: issue.identifier ?? null,
      catalog,
      code: catalog.code,
      prose: unresolvedProse(catalog.code, catalog.message),
    };
  }

  const trustTier = String(
    (catalog.application as { trustTier?: unknown }).trustTier ?? "",
  );
  if (trustTier !== "VALIDATED" && trustTier !== "CERTIFIED") {
    await deps.updateIssue(issue.id, {
      status: "blocked",
      blockedReasonType: "system_error",
      executionState: {
        catalogResolve: {
          status: "unresolved",
          code: "INSUFFICIENT_TRUST",
          message: `resolver returned non-spend trustTier=${trustTier}`,
          raw: catalog,
        },
      },
    });
    return {
      outcome: "unresolved",
      intent,
      requirement,
      issueId: issue.id,
      issueIdentifier: issue.identifier ?? null,
      catalog,
      code: "INSUFFICIENT_TRUST",
      prose: unresolvedProse(
        "INSUFFICIENT_TRUST",
        "Catalog result was not VALIDATED/CERTIFIED",
      ),
    };
  }

  await deps.updateIssue(issue.id, {
    executionState: {
      catalogResolve: catalog,
    },
  });

  return {
    outcome: "resolved",
    intent,
    requirement,
    issueId: issue.id,
    issueIdentifier: issue.identifier ?? null,
    catalog,
    prose: resolvedProse(intent.title, issue.identifier ?? null),
  };
}
