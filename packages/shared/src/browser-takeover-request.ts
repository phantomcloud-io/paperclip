import { z } from "zod";
import {
  BROWSER_HYDRATION_REASONS,
  BROWSER_HYDRATION_RISK_TIERS,
} from "./constants.js";
import {
  createIssueThreadInteractionSchema,
  issueThreadInteractionContinuationPolicySchema,
  type CreateIssueThreadInteraction,
} from "./validators/issue.js";

/**
 * M2.0 task/run trigger contract — explicit agent/run hook for “need access”.
 *
 * When an agent cannot continue because interactive site login (e.g. Google/Drive
 * in Access Browser) is required, call:
 *
 *   POST /api/issues/{issueId}/browser-access
 *
 * with this body. Paperclip creates a real `request_confirmation` with
 * `actionType: "browser_takeover"`; notificationCategory is derived server-side
 * (`security_sensitive` for always-sensitive reasons / high riskTier).
 *
 * Push (`issue.thread_interaction.created`) and Approvals listing follow the
 * existing interaction path. Proxy opens Access Browser via Approvals →
 * Face ID grant (`respond-with-grant`) → AccessBrowser navigation — not this
 * endpoint.
 *
 * Non-claims for this hook alone:
 * - ≠ readyForRealSite
 * - ≠ Settings Drive OAuth
 * - ≠ Connect Claude unlock
 * - ≠ HydrationGrant attach on run-task (Lane E)
 */
export const createBrowserTakeoverRequestSchema = z.object({
  /** Operator-facing site label (Drive exemplar OK). Used in title/prompt defaults. */
  siteLabel: z.string().trim().min(1).max(80),
  /**
   * Hostname for Access Browser grant-store upsert / live navigate
   * (e.g. `www.google.com`). Persisted on the interaction payload so Proxy
   * can open Access Browser without inventing a host. Prefer an explicit
   * host over deriving from siteLabel.
   */
  host: z.string().trim().min(1).max(255).optional(),
  profileId: z.string().trim().min(1).max(255),
  siteBindingIds: z.array(z.string().trim().min(1).max(255)).min(1).max(50),
  hydrationReason: z.enum(BROWSER_HYDRATION_REASONS),
  riskTier: z.enum(BROWSER_HYDRATION_RISK_TIERS),
  prompt: z.string().trim().min(1).max(1000).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
  detailsMarkdown: z.string().max(20000).nullable().optional(),
  acceptLabel: z.string().trim().min(1).max(80).nullable().optional(),
  rejectLabel: z.string().trim().min(1).max(80).nullable().optional(),
  /** Default `none` — grant attach / wake-on-grant is Lane E, not M2.0. */
  continuationPolicy: issueThreadInteractionContinuationPolicySchema.optional().default("none"),
  idempotencyKey: z.string().trim().max(255).nullable().optional(),
  sourceCommentId: z.string().uuid().nullable().optional(),
  sourceRunId: z.string().uuid().nullable().optional(),
  allowedRuntimeRegion: z.string().trim().min(1).max(120).optional(),
  allowedCapabilities: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
});

export type CreateBrowserTakeoverRequest = z.infer<typeof createBrowserTakeoverRequestSchema>;

/** Map a browser-access request into a createInteraction payload (browser_takeover). */
export function buildBrowserTakeoverInteractionCreate(
  input: CreateBrowserTakeoverRequest,
): Extract<CreateIssueThreadInteraction, { kind: "request_confirmation" }> {
  const site = input.siteLabel.trim();
  const title = (input.title?.trim() || `${site} sign-in approval`).slice(0, 240);
  const prompt =
    (input.prompt?.trim() || `Authorize a delegated browser session for ${site}?`).slice(0, 1000);

  // Parse without sourceRunId — agent run ids are stamped by the route after auth
  // (same pattern as POST /interactions) and may not be re-validated as UUID here.
  const created = createIssueThreadInteractionSchema.parse({
    kind: "request_confirmation",
    continuationPolicy: input.continuationPolicy ?? "none",
    idempotencyKey: input.idempotencyKey ?? null,
    sourceCommentId: input.sourceCommentId ?? null,
    sourceRunId: null,
    title,
    summary: input.summary ?? null,
    payload: {
      version: 1,
      prompt,
      acceptLabel: input.acceptLabel ?? "Approve",
      rejectLabel: input.rejectLabel ?? "Deny",
      detailsMarkdown: input.detailsMarkdown ?? null,
      actionType: "browser_takeover",
      hydrationReason: input.hydrationReason,
      riskTier: input.riskTier,
      profileId: input.profileId,
      siteBindingIds: input.siteBindingIds,
      // Persist handoff keys Proxy needs after Face ID → Access Browser.
      siteLabel: site,
      ...(input.host?.trim() ? { host: input.host.trim() } : {}),
      ...(input.allowedRuntimeRegion ? { allowedRuntimeRegion: input.allowedRuntimeRegion } : {}),
      ...(input.allowedCapabilities ? { allowedCapabilities: input.allowedCapabilities } : {}),
    },
  });

  if (created.kind !== "request_confirmation") {
    throw new Error("expected request_confirmation browser_takeover interaction");
  }
  return {
    ...created,
    sourceRunId: input.sourceRunId ?? null,
  };
}
