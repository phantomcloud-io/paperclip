import { z } from "zod";
import {
  BROWSER_HYDRATION_REASONS,
  BROWSER_HYDRATION_RISK_TIERS,
  type BrowserHydrationReason,
} from "./constants.js";
import {
  createIssueThreadInteractionSchema,
  issueThreadInteractionContinuationPolicySchema,
  type CreateIssueThreadInteraction,
} from "./validators/issue.js";

/**
 * Agent-invented / legacy reason strings seen in dogfood → locked enum.
 * WHY: prompts listed field names but not enum values; Proxy/paperclip
 * agents commonly emit `task_needs_site_session` and get HTTP 400, blocking
 * Face ID takeover mint entirely. Map at the contract boundary; do not grow
 * the product enum for slang.
 */
export const BROWSER_HYDRATION_REASON_ALIASES: Readonly<Record<string, BrowserHydrationReason>> = {
  // Dogfood agents invent this when they mean “first use of stored identity.”
  // Map to FIRST_SESSION_ACTIVATION — do not grow the product enum for slang.
  task_needs_site_session: "FIRST_SESSION_ACTIVATION",
};

/** Default when agent omit/empty — Nest spend rejects empty allowedCapabilities. */
export const BROWSER_ACCESS_DEFAULT_ALLOWED_CAPABILITIES = ["navigate"] as const;

import {
  normalizeHydrationGrantHost,
  hostToSiteBindingSlug,
} from "./hydration-grant-host.js";

export { normalizeHydrationGrantHost, hostToSiteBindingSlug };

function normalizeHydrationReason(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  return BROWSER_HYDRATION_REASON_ALIASES[trimmed] ?? trimmed;
}

/**
 * Board comment / markdown paste often HTML-escapes mint JSON
 * (`FIRST\_SESSION`, `\["navigate"]`, `&#x20;`). Undo that at the contract
 * boundary so agents/humans can paste from the issue thread.
 */
export function unescapeBrowserAccessBoardPaste(value: string): string {
  return value
    .replace(/&#x20;/gi, " ")
    .replace(/&#32;/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\\_/g, "_")
    .replace(/\\\[/g, "[")
    .replace(/\\]/g, "]");
}

function normalizeBrowserAccessBody(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const body = { ...(raw as Record<string, unknown>) };
  for (const key of Object.keys(body)) {
    const value = body[key];
    if (typeof value === "string") {
      body[key] = unescapeBrowserAccessBoardPaste(value);
    }
  }
  // Caps sometimes arrive as a board-escaped JSON string instead of an array.
  if (typeof body.allowedCapabilities === "string") {
    const capsRaw = unescapeBrowserAccessBoardPaste(body.allowedCapabilities).trim();
    try {
      const parsed = JSON.parse(capsRaw) as unknown;
      if (Array.isArray(parsed)) body.allowedCapabilities = parsed;
    } catch {
      // leave for zod to reject
    }
  }
  if (typeof body.hydrationReason === "string") {
    const trimmed = body.hydrationReason.trim();
    const aliased = BROWSER_HYDRATION_REASON_ALIASES[trimmed];
    if (aliased) {
      body.hydrationReason = aliased;
      // Slang path omitted tier in dogfood; escalate to high so Expo gets
      // security_sensitive / Time Sensitive (same as preferred FIRST_SESSION dogfood).
      if (body.riskTier === undefined || body.riskTier === null || body.riskTier === "") {
        body.riskTier = "high";
      }
    }
  }
  return body;
}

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
export const createBrowserTakeoverRequestSchema = z.preprocess(
  normalizeBrowserAccessBody,
  z
    .object({
      /** Operator-facing site label (Drive exemplar OK). Used in title/prompt defaults. */
      siteLabel: z.string().trim().min(1).max(80),
      /**
       * Hostname for Access Browser / Gate C claims.host
       * (e.g. `drive.google.com`). Prefer host over opaque siteBindingIds —
       * never invent google-web.
       */
      host: z.string().trim().min(1).max(255).optional(),
      profileId: z.string().trim().min(1).max(255),
      /**
       * Optional when `host` is present (Gate C host-first). Nest still needs
       * non-empty bindings on the issued grant — mint derives
       * `site-{fqdn-with-dashes}` when omitted.
       */
      siteBindingIds: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
      hydrationReason: z.preprocess(normalizeHydrationReason, z.enum(BROWSER_HYDRATION_REASONS)),
      /** Default medium when omitted — agents often forget the field. */
      riskTier: z.enum(BROWSER_HYDRATION_RISK_TIERS).default("medium"),
      prompt: z.string().trim().min(1).max(1000).optional(),
      title: z.string().trim().min(1).max(240).optional(),
      summary: z.string().trim().max(1000).nullable().optional(),
      detailsMarkdown: z.string().max(20000).nullable().optional(),
      acceptLabel: z.string().trim().min(1).max(80).nullable().optional(),
      rejectLabel: z.string().trim().min(1).max(80).nullable().optional(),
      /**
       * Default `wake_assignee_on_accept` — Face ID Accept must re-wake Proxy with
       * the persisted HydrationGrant (Lane E). `none` left Proxy on `todo` with a
       * stranded grant (VAN-58 Gate C: Accept 200, no post-Accept run-task).
       * Explicit `none` remains allowed for callers that deliberately mute wake.
       */
      continuationPolicy: issueThreadInteractionContinuationPolicySchema
        .optional()
        .default("wake_assignee_on_accept"),
      idempotencyKey: z.string().trim().max(255).nullable().optional(),
      sourceCommentId: z.string().uuid().nullable().optional(),
      sourceRunId: z.string().uuid().nullable().optional(),
      allowedRuntimeRegion: z.string().trim().min(1).max(120).optional(),
      allowedCapabilities: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    })
    .superRefine((value, ctx) => {
      const hasBindings = Boolean(value.siteBindingIds && value.siteBindingIds.length > 0);
      const hostNormalized =
        typeof value.host === "string" ? normalizeHydrationGrantHost(value.host) : null;
      if (!hasBindings && !hostNormalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "siteBindingIds or a valid host is required",
          path: hasBindings ? ["host"] : ["siteBindingIds"],
        });
      }
      if (typeof value.host === "string" && value.host.trim() && !hostNormalized) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "host must be a hostname (e.g. drive.google.com)",
          path: ["host"],
        });
      }
    }),
);

export type CreateBrowserTakeoverRequest = z.infer<typeof createBrowserTakeoverRequestSchema>;

/** Map a browser-access request into a createInteraction payload (browser_takeover). */
export function buildBrowserTakeoverInteractionCreate(
  input: CreateBrowserTakeoverRequest,
): Extract<CreateIssueThreadInteraction, { kind: "request_confirmation" }> {
  const site = input.siteLabel.trim();
  const title = (input.title?.trim() || `${site} sign-in approval`).slice(0, 240);
  const prompt =
    (input.prompt?.trim() || `Authorize a delegated browser session for ${site}?`).slice(0, 1000);

  const host = input.host?.trim() ? normalizeHydrationGrantHost(input.host) : null;
  const explicitBindings = (input.siteBindingIds ?? []).map((id) => id.trim()).filter(Boolean);
  // Gate C: host claim is primary. When agents omit bindings, derive a temporary
  // FQDN slug so Nest's non-empty siteBindingIds parse still passes — never google-web.
  let siteBindingIds = explicitBindings;
  if (siteBindingIds.length === 0 && host) {
    const slug = hostToSiteBindingSlug(host);
    if (slug) siteBindingIds = [slug];
  }
  if (siteBindingIds.length === 0) {
    throw new Error("siteBindingIds or a valid host is required for browser_takeover");
  }

  // Parse without sourceRunId — agent run ids are stamped by the route after auth
  // (same pattern as POST /interactions) and may not be re-validated as UUID here.
  const created = createIssueThreadInteractionSchema.parse({
    kind: "request_confirmation",
    continuationPolicy: input.continuationPolicy ?? "wake_assignee_on_accept",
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
      siteBindingIds,
      // Persist handoff keys Proxy needs after Face ID → Access Browser.
      siteLabel: site,
      ...(host ? { host } : {}),
      ...(input.allowedRuntimeRegion ? { allowedRuntimeRegion: input.allowedRuntimeRegion } : {}),
      // WHY: Face ID → Nest run-task spend fails closed with empty caps
      // (HYDRATION_GRANT_SCOPE_DENIED). Default navigate when omitted or [].
      allowedCapabilities:
        input.allowedCapabilities && input.allowedCapabilities.length > 0
          ? input.allowedCapabilities
          : [...BROWSER_ACCESS_DEFAULT_ALLOWED_CAPABILITIES],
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
