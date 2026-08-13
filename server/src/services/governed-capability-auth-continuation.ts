/**
 * Track C3 — build GCR v1 from C2 Catalog resolve + drive to Need Access.
 *
 * Calls real parseGovernedCapabilityRequestV1, then
 * driveGovernedCapabilityToContinuation({ stopAfter: "need_access" }).
 *
 * STOP before Face ID / grant / browser execution.
 * Host comes only from Catalog derivedOrigins after identity resolve —
 * never invented as application identity.
 */

import type { Db } from "@paperclipai/db";
import {
  buildBrowserTakeoverInteractionCreate,
  createBrowserTakeoverRequestSchema,
  parseGovernedCapabilityRequestV1,
  type GovernedCapabilityRequestV1,
  type ParseGovernedCapabilityRequestV1Result,
} from "@paperclipai/shared";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { issueService } from "./issues.js";
import { logger } from "../middleware/logger.js";

export type CatalogResolvedApplication = {
  authorizedApplicationId: string;
  displayName: string;
  primitiveId?: string | null;
  trustTier: string;
  capabilityClasses?: string[];
  matchedCapabilityClasses?: string[];
  derivedOrigins: string[];
  operationHint?: string;
};

export type BuildGcrFromCatalogInput = {
  issueId: string;
  companyId: string;
  subjectAgentId: string;
  utterance: string;
  application: CatalogResolvedApplication;
  /** Policy default — not Catalog identity. */
  profileId?: string;
  sourceRunId?: string | null;
};

export type BuildGcrResult =
  | { ok: true; gcr: GovernedCapabilityRequestV1; fieldSources: Record<string, string> }
  | { ok: false; code: string; message: string };

/**
 * Explicit field sources for cross-boundary assertions.
 * Mutation pins fail if these are dropped or host-substituted inventively.
 */
export function buildGovernedCapabilityRequestFromCatalogResolve(
  input: BuildGcrFromCatalogInput,
): BuildGcrResult {
  const app = input.application;
  if (!app?.authorizedApplicationId?.trim()) {
    return {
      ok: false,
      code: "MISSING_AUTHORIZED_APPLICATION_ID",
      message: "C2 resolved state lacks authorizedApplicationId",
    };
  }
  if (app.trustTier !== "VALIDATED" && app.trustTier !== "CERTIFIED") {
    return {
      ok: false,
      code: "INSUFFICIENT_TRUST",
      message: `trustTier=${app.trustTier} is not spend-eligible`,
    };
  }
  const displayName = String(app.displayName ?? "").trim();
  if (!displayName) {
    return {
      ok: false,
      code: "MISSING_APPLICATION_LABEL",
      message: "resolved application has no displayName",
    };
  }
  const origins = (app.derivedOrigins ?? [])
    .map((h) => String(h).trim().toLowerCase())
    .filter(Boolean);
  if (origins.length === 0) {
    return {
      ok: false,
      code: "EMPTY_ORIGINS",
      message:
        "Catalog derivedOrigins empty — refuse host invention / site-binding identity",
    };
  }
  const host = origins[0]!;
  if (!input.issueId?.trim() || !input.companyId?.trim()) {
    return {
      ok: false,
      code: "MISSING_TENANT_OR_ISSUE",
      message: "issueId and companyId are required",
    };
  }
  if (!input.subjectAgentId?.trim()) {
    return {
      ok: false,
      code: "MISSING_SUBJECT_AGENT",
      message: "subject.agentId is required for Auth continuation",
    };
  }
  const utterance = String(input.utterance ?? "").trim();
  if (!utterance) {
    return {
      ok: false,
      code: "MISSING_UTTERANCE",
      message: "provenance.utterance required",
    };
  }

  const matched =
    app.matchedCapabilityClasses?.length
      ? app.matchedCapabilityClasses
      : app.capabilityClasses ?? [];
  const allowedCapabilities = [
    ...new Set(
      matched
        .map((c) => String(c).trim().toLowerCase())
        .filter((c) =>
          ["navigate", "observe", "interact", "read", "sensitive"].includes(c),
        ),
    ),
  ];
  if (allowedCapabilities.length === 0) {
    return {
      ok: false,
      code: "CAPABILITY_MISMATCH",
      message: "no browser-usable capability classes on resolved application",
    };
  }

  const profileId = (input.profileId ?? "default-v1").trim() || "default-v1";
  const operationHint = app.operationHint ?? "capability";
  const idempotencyKey = [
    "gcr",
    input.issueId,
    app.authorizedApplicationId,
    operationHint,
  ].join(":");

  const gcr: GovernedCapabilityRequestV1 = {
    version: 1,
    kind: "governed_capability_request",
    capability: "browser_session",
    issueId: input.issueId,
    companyId: input.companyId,
    subject: { kind: "agent", agentId: input.subjectAgentId },
    target: { applicationLabel: displayName, host },
    provenance: {
      lane: "judgment_execution",
      utterance,
      sourceRunId: input.sourceRunId ?? null,
    },
    request: {
      siteLabel: displayName,
      host,
      profileId,
      hydrationReason: "FIRST_SESSION_ACTIVATION",
      riskTier: "high",
      allowedCapabilities,
      continuationPolicy: "wake_assignee_on_accept",
      idempotencyKey,
    },
  };

  const fieldSources: Record<string, string> = {
    "issueId": "durable_issue.id",
    "companyId": "durable_issue.companyId",
    "subject.agentId": "facilitator_or_executor_agent",
    "target.applicationLabel": "catalogResolve.application.displayName",
    "target.host": "catalogResolve.application.derivedOrigins[0]",
    "request.siteLabel": "catalogResolve.application.displayName",
    "request.host": "catalogResolve.application.derivedOrigins[0]",
    "request.allowedCapabilities":
      "catalogResolve.application.matchedCapabilityClasses|capabilityClasses",
    "request.profileId": "policy_default:default-v1",
    "request.hydrationReason": "policy_default:FIRST_SESSION_ACTIVATION",
    "request.riskTier": "policy_default:high",
    "request.continuationPolicy": "policy_default:wake_assignee_on_accept",
    "request.idempotencyKey":
      "issueId+authorizedApplicationId+operationHint",
    "capability": "literal:browser_session (Auth seam class)",
    "authorizedApplicationId_audit":
      "catalogResolve.application.authorizedApplicationId (not a GCR field; persisted on executionState)",
  };

  return { ok: true, gcr, fieldSources };
}

export type AuthDriveStopAfter = "need_access";

export type AuthContinuationNeedAccessResult = {
  interactionId: string;
  companyId: string;
  issueId: string;
  agentId: string;
  status: "pending";
  kind: "request_confirmation";
  actionType: "browser_takeover";
  host: string;
  siteLabel: string;
  /** Provenance: Catalog app id — not reconstructed from host. */
  authorizedApplicationId: string;
  stoppedBeforeFaceId: true;
};

export type DriveGovernedCapabilityOptions = {
  /**
   * C3 production path: stop after pending Need Access.
   * Full grant / Face ID is Auth dogfood-only and not implemented here.
   */
  stopAfter: AuthDriveStopAfter;
  /** Optional Catalog app id for durable association. */
  authorizedApplicationId?: string;
};

/**
 * Drive a parsed/validated GCR to durable Need Access continuation.
 *
 * Real Auth composition entry (paperclip#261 harness HOP 1), promoted for C3.
 * Does NOT register devices, issue grants, or wake for Face ID.
 */
export async function driveGovernedCapabilityToContinuation(
  db: Db,
  request: GovernedCapabilityRequestV1,
  options: DriveGovernedCapabilityOptions,
): Promise<AuthContinuationNeedAccessResult> {
  if (options.stopAfter !== "need_access") {
    throw new Error(
      "C3 driveGovernedCapabilityToContinuation only supports stopAfter=need_access (no Face ID)",
    );
  }

  const parseResult = parseGovernedCapabilityRequestV1(request);
  if (!parseResult.ok) {
    throw new Error(
      `GCR parse failed: ${parseResult.errors.map((e) => `${e.path}:${e.message}`).join("; ")}`,
    );
  }
  const gcr = parseResult.value;

  if (
    options.authorizedApplicationId === undefined ||
    !String(options.authorizedApplicationId).trim()
  ) {
    // Defense: C3 must carry Catalog identity alongside host for audit.
    // Host alone is not application identity.
    throw new Error(
      "authorizedApplicationId required — refuse host-derived identity substitute",
    );
  }

  const interactionsSvc = issueThreadInteractionService(db);
  const parsedBody = createBrowserTakeoverRequestSchema.parse(gcr.request);
  const createInput = buildBrowserTakeoverInteractionCreate(parsedBody);
  const created = await interactionsSvc.create(
    { id: gcr.issueId, companyId: gcr.companyId },
    createInput,
    { agentId: gcr.subject.agentId, userId: null },
  );

  const payload = (created.payload ?? {}) as unknown as Record<string, unknown>;
  return {
    interactionId: created.id,
    companyId: gcr.companyId,
    issueId: gcr.issueId,
    agentId: gcr.subject.agentId,
    status: "pending",
    kind: "request_confirmation",
    actionType: "browser_takeover",
    host: String(payload.host ?? gcr.request.host),
    siteLabel: String(payload.siteLabel ?? gcr.request.siteLabel),
    authorizedApplicationId: options.authorizedApplicationId,
    stoppedBeforeFaceId: true,
  };
}

export type RunC3NeedAccessInput = {
  db: Db;
  issueId: string;
  companyId: string;
  subjectAgentId: string;
  utterance: string;
  catalogResolve: {
    status: "resolved";
    application: CatalogResolvedApplication;
  };
  /** Mutation seams */
  bypassParser?: boolean;
  suppressContinuation?: boolean;
  /** Injected for tests */
  drive?: typeof driveGovernedCapabilityToContinuation;
  updateIssue?: (
    id: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
};

export type RunC3NeedAccessResult =
  | {
      outcome: "need_access_pending";
      gcr: GovernedCapabilityRequestV1;
      fieldSources: Record<string, string>;
      continuation: AuthContinuationNeedAccessResult;
      prose: string;
    }
  | {
      outcome: "blocked";
      code: string;
      message: string;
      prose: string;
      gcr?: GovernedCapabilityRequestV1;
      parse?: ParseGovernedCapabilityRequestV1Result;
    };

/**
 * C3 pipeline: C2 resolved Catalog → GCR → parse → drive(need_access) → persist.
 */
export async function runGovernedCapabilityNeedAccess(
  input: RunC3NeedAccessInput,
): Promise<RunC3NeedAccessResult> {
  if (input.catalogResolve?.status !== "resolved") {
    return {
      outcome: "blocked",
      code: "NO_RESOLVED_APPLICATION",
      message: "C2 has no durable resolved Catalog application",
      prose:
        "Catalog resolution is missing or blocked — Auth Need Access was not requested.",
    };
  }

  const built = buildGovernedCapabilityRequestFromCatalogResolve({
    issueId: input.issueId,
    companyId: input.companyId,
    subjectAgentId: input.subjectAgentId,
    utterance: input.utterance,
    application: input.catalogResolve.application,
  });
  if (!built.ok) {
    return {
      outcome: "blocked",
      code: built.code,
      message: built.message,
      prose: `Cannot construct governed capability request (${built.code}: ${built.message}).`,
    };
  }

  let parseResult: ParseGovernedCapabilityRequestV1Result;
  if (input.bypassParser) {
    return {
      outcome: "blocked",
      code: "PARSER_BYPASSED",
      message: "parseGovernedCapabilityRequestV1 was bypassed",
      prose: "Auth composition refused: GCR parser bypass is not allowed.",
      gcr: built.gcr,
    };
  }
  parseResult = parseGovernedCapabilityRequestV1(built.gcr);
  if (!parseResult.ok) {
    return {
      outcome: "blocked",
      code: "MALFORMED_GCR",
      message: parseResult.errors.map((e) => `${e.path}: ${e.message}`).join("; "),
      prose: "Governed capability request failed Auth contract validation.",
      gcr: built.gcr,
      parse: parseResult,
    };
  }

  if (input.suppressContinuation) {
    return {
      outcome: "blocked",
      code: "CONTINUATION_SUPPRESSED",
      message: "Need Access continuation persistence was suppressed",
      prose: "Auth continuation was not persisted.",
      gcr: parseResult.value,
      parse: parseResult,
    };
  }

  const drive = input.drive ?? driveGovernedCapabilityToContinuation;
  let continuation: AuthContinuationNeedAccessResult;
  try {
    continuation = await drive(input.db, parseResult.value, {
      stopAfter: "need_access",
      authorizedApplicationId:
        input.catalogResolve.application.authorizedApplicationId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ err, issueId: input.issueId }, "C3 Auth drive failed");
    return {
      outcome: "blocked",
      code: "AUTH_REJECTED",
      message,
      prose: `Auth Plane rejected the governed capability request (${message}).`,
      gcr: parseResult.value,
      parse: parseResult,
    };
  }

  const updateIssue =
    input.updateIssue ??
    ((id, data) => issueService(input.db).update(id, data as any));
  await updateIssue(input.issueId, {
    executionState: {
      catalogResolve: input.catalogResolve,
      needAccess: {
        status: "pending",
        interactionId: continuation.interactionId,
        authorizedApplicationId: continuation.authorizedApplicationId,
        host: continuation.host,
        siteLabel: continuation.siteLabel,
        stoppedBeforeFaceId: true,
      },
      gcr: {
        version: 1,
        capability: "browser_session",
        idempotencyKey: parseResult.value.request.idempotencyKey,
        fieldSources: built.fieldSources,
      },
    },
  });

  return {
    outcome: "need_access_pending",
    gcr: parseResult.value,
    fieldSources: built.fieldSources,
    continuation,
    prose:
      `Need Access is pending for "${continuation.siteLabel}" ` +
      `(Catalog app ${continuation.authorizedApplicationId}). ` +
      `Face ID / browser execution has not started.`,
  };
}
