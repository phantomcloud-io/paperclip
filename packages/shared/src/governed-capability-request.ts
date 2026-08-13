/**
 * GovernedCapabilityRequest v1 — Judgment/Execution ↔ Auth Plane contract.
 *
 * Promoted from Auth Plane acceptance fixture (paperclip#261) for Track C3
 * production composition. Envelope is .strict(); request is non-strict to
 * mirror createBrowserTakeoverRequestSchema.
 */

import { z } from "zod";

export interface GovernedCapabilityRequestV1 {
  version: 1;
  kind: "governed_capability_request";
  capability: "browser_session";
  issueId: string;
  companyId: string;
  subject: {
    kind: "agent";
    agentId: string;
  };
  target: {
    applicationLabel: string;
    host: string;
  };
  provenance: {
    lane: "judgment_execution";
    utterance: string;
    sourceRunId: string | null;
  };
  request: {
    siteLabel: string;
    host: string;
    profileId: string;
    hydrationReason: string;
    riskTier: "low" | "medium" | "high";
    allowedCapabilities: string[];
    continuationPolicy: "wake_assignee_on_accept" | "wake_assignee" | "none";
    idempotencyKey: string;
  };
}

export const governedCapabilityRequestV1RequestSchema = z.object({
  siteLabel: z.string().trim().min(1),
  host: z.string().trim().min(1),
  profileId: z.string().trim().min(1),
  hydrationReason: z.string().trim().min(1),
  riskTier: z.enum(["low", "medium", "high"]),
  allowedCapabilities: z.array(z.string().trim().min(1)),
  continuationPolicy: z.enum(["wake_assignee_on_accept", "wake_assignee", "none"]),
  idempotencyKey: z.string().trim().min(1),
});

export const governedCapabilityRequestV1Schema = z
  .object({
    version: z.literal(1),
    kind: z.literal("governed_capability_request"),
    capability: z.literal("browser_session"),
    issueId: z.string().trim().min(1),
    companyId: z.string().trim().min(1),
    subject: z
      .object({
        kind: z.literal("agent"),
        agentId: z.string().trim().min(1),
      })
      .strict(),
    target: z
      .object({
        applicationLabel: z.string().trim().min(1),
        host: z.string().trim().min(1),
      })
      .strict(),
    provenance: z
      .object({
        lane: z.literal("judgment_execution"),
        utterance: z.string().trim().min(1),
        sourceRunId: z.string().nullable(),
      })
      .strict(),
    request: governedCapabilityRequestV1RequestSchema,
  })
  .strict();

export const GOVERNED_CAPABILITY_REQUEST_V1_CONSUMED_PATHS: ReadonlyArray<{
  path: string;
  consumed: boolean;
  seam: string;
}> = [
  { path: "version", consumed: true, seam: "parseGovernedCapabilityRequestV1" },
  { path: "kind", consumed: true, seam: "parseGovernedCapabilityRequestV1" },
  { path: "capability", consumed: true, seam: "parseGovernedCapabilityRequestV1 → browser_takeover" },
  { path: "issueId", consumed: true, seam: "interaction create / browser-access" },
  { path: "companyId", consumed: true, seam: "assertCompanyAccess + persist check" },
  { path: "subject.kind", consumed: true, seam: "agent-actor selection" },
  { path: "subject.agentId", consumed: true, seam: "createdByAgentId + continuation target" },
  { path: "target.applicationLabel", consumed: true, seam: "pending payload siteLabel" },
  { path: "target.host", consumed: true, seam: "pending payload host + grant host" },
  { path: "provenance.lane", consumed: false, seam: "audit only" },
  { path: "provenance.utterance", consumed: false, seam: "audit only" },
  { path: "provenance.sourceRunId", consumed: false, seam: "audit / user-actor only" },
  { path: "request.siteLabel", consumed: true, seam: "browser-takeover-request" },
  { path: "request.host", consumed: true, seam: "browser-takeover-request" },
  { path: "request.profileId", consumed: true, seam: "browser-takeover-request" },
  { path: "request.hydrationReason", consumed: true, seam: "notification category" },
  { path: "request.riskTier", consumed: true, seam: "grant validity policy" },
  { path: "request.allowedCapabilities", consumed: true, seam: "browser-takeover-request" },
  { path: "request.continuationPolicy", consumed: true, seam: "wake gate" },
  { path: "request.idempotencyKey", consumed: true, seam: "interaction dedupe" },
];

export interface GovernedCapabilityRequestContractError {
  path: string;
  message: string;
  code: string;
}

export type ParseGovernedCapabilityRequestV1Result =
  | { ok: true; value: GovernedCapabilityRequestV1 }
  | { ok: false; errors: GovernedCapabilityRequestContractError[] };

/**
 * Validate a candidate governed-capability-request against the v1 contract.
 * Judgment calls this BEFORE driveGovernedCapabilityToContinuation.
 */
export function parseGovernedCapabilityRequestV1(
  input: unknown,
): ParseGovernedCapabilityRequestV1Result {
  const result = governedCapabilityRequestV1Schema.safeParse(input);
  if (result.success) {
    return { ok: true, value: result.data as GovernedCapabilityRequestV1 };
  }
  return {
    ok: false,
    errors: result.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    })),
  };
}
