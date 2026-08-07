/**
 * Lock-screen / shade copy. Uses operator-facing titles only — never prompt
 * text, credentials, grant payloads, or other secrets.
 *
 * Security-sensitive shade layout (iOS):
 *   TIME-SENSITIVE  (system badge via interruptionLevel)
 *   Access Requested
 *   We need {site} access to complete this task.
 *   Authorizing: Browser session access
 */

export type PushNotificationCategoryKey =
  | "info_needed"
  | "proposed_work"
  | "work_ready"
  | "action_confirmation"
  | "security_sensitive";

/**
 * SEC-DEC-712 / AUTH-PLANE-S1 Stage 6 (closes proxy#134 review F1): grant
 * class -> human copy for push-delivered approval surfaces. The device
 * signature is what binds the grant class to the human's approval, so every
 * surface that leads to a signature must state the class of authority being
 * authorized — including this server-composed shade body, which iOS
 * background delivery (secure category already attached) and Android
 * secure-channel delivery show verbatim without the app's local twin.
 *
 * KEEP IN SYNC — strings must stay byte-identical with:
 * - proxy-mobile src/api/hydration-grant.ts `GRANT_CLASS_COPY` /
 *   `grantClassAuthorizationLine`. The app's re-presented twin appends the
 *   same line only when the body does not already contain it, so identical
 *   strings mean exactly one line on every surface, never two.
 * - paperclip#235 (typed grant issuance, unmerged): when its grant-class
 *   enum lands, key this map off that enum instead of the local literal.
 * Never render a raw enum value in user-facing copy.
 */
export const GRANT_CLASS_PUSH_COPY = {
  hydration: "Browser session access",
} as const;

export type PushGrantClass = keyof typeof GRANT_CLASS_PUSH_COPY;

/** The one line approval pushes carry, e.g. "Authorizing: Browser session access". */
export function grantClassAuthorizationLine(type: PushGrantClass = "hydration"): string {
  return `Authorizing: ${GRANT_CLASS_PUSH_COPY[type]}`;
}

/**
 * Mirror of proxy-mobile ensure-actionable-notification.ts composition:
 * append the class line unless the body already carries it, so the server
 * copy and the app's local twin can never stack duplicate lines.
 */
function withGrantClassLine(body: string, type: PushGrantClass = "hydration"): string {
  const line = grantClassAuthorizationLine(type);
  return body.includes(line) ? body : `${body}\n${line}`;
}

const GENERIC_COPY: Record<PushNotificationCategoryKey, { title: string; body: string }> = {
  info_needed: { title: "Question for you", body: "Open Proxy to answer." },
  proposed_work: { title: "Suggested work", body: "Open Proxy to review." },
  work_ready: { title: "Proxy has an update", body: "Open Proxy for the answer." },
  action_confirmation: { title: "Approval needed", body: "Open Proxy to review." },
  security_sensitive: {
    title: "Access Requested",
    body: "We need access to complete this task.",
  },
};

/** Strip boilerplate so "LegalZoom sign-in approval" → "LegalZoom". */
export function deriveAccessLabel(interactionTitle: string | null | undefined): string | null {
  const raw = typeof interactionTitle === "string" ? interactionTitle.trim() : "";
  if (!raw) return null;

  const stripped = raw
    .replace(
      /\b(sign[-\s]?in|log\s*in|access|approval|authorize|authorization|needed|request(?:ing)?|session|browser|delegated)\b/gi,
      " ",
    )
    .replace(/[^a-zA-Z0-9.&+\-/\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let label = stripped.length >= 2 ? stripped : raw.split(/\s+/).slice(0, 4).join(" ");
  if (label.length > 48) label = `${label.slice(0, 45)}…`;
  return label || null;
}

export type PushCopyContext = {
  interactionTitle?: string | null;
  issueIdentifier?: string | null;
  issueTitle?: string | null;
  /**
   * `request_confirmation` payload actionType when known —
   * `"browser_takeover"` marks a grant-signing approval. Sourced from the
   * created-event details (browser-access route) or the pending-interaction
   * row (push-send resolvePushCopyContext).
   */
  actionType?: string | null;
  /**
   * Grant class for a signing approval. Phase 1–2 interactions carry no
   * class field, and the issuer's only class today is hydration (the issuer
   * decides the class — SEC-DEC-712), so composition defaults to hydration:
   * the line is always shown for signing approvals, never blank.
   */
  grantClass?: PushGrantClass | null;
};

export function buildNotificationCopy(
  category: PushNotificationCategoryKey,
  context: PushCopyContext = {},
): { title: string; body: string } {
  const fallback = GENERIC_COPY[category];

  if (category === "security_sensitive") {
    // SEC-DEC-712: unconditional class line. security_sensitive derives
    // exclusively from browser_takeover hydration requests today (see
    // resolveNotificationCategoryForCreate — the same assumption the
    // proxy-mobile twin makes), and its shade Approve action Face-ID-signs a
    // grant directly, so this body is itself an approval surface. Never gate
    // the line on payload lookups: the iOS-background / Android-secure-channel
    // deliveries this fixes are exactly the ones with no second chance.
    const grantClass = context.grantClass ?? "hydration";
    const access = deriveAccessLabel(context.interactionTitle);
    if (access) {
      return {
        title: "Access Requested",
        body: withGrantClassLine(`We need ${access} access to complete this task.`, grantClass),
      };
    }
    const issueHint =
      typeof context.issueIdentifier === "string" && context.issueIdentifier.trim()
        ? context.issueIdentifier.trim()
        : null;
    if (issueHint) {
      return {
        title: "Access Requested",
        body: withGrantClassLine(`We need access for ${issueHint} to complete this task.`, grantClass),
      };
    }
    return { title: fallback.title, body: withGrantClassLine(fallback.body, grantClass) };
  }

  if (category === "action_confirmation") {
    const title =
      typeof context.interactionTitle === "string" && context.interactionTitle.trim()
        ? context.interactionTitle.trim().slice(0, 60)
        : fallback.title;
    // Browser takeovers at low/medium risk tier land here (non-always-
    // sensitive reasons — deriveBrowserHydrationNotificationCategory), and
    // their body tap still leads to Face ID signing, so they carry the class
    // line too. Plain confirmations (no browser_takeover actionType) are not
    // signing approvals and must not claim to authorize anything.
    const body =
      context.actionType === "browser_takeover"
        ? withGrantClassLine(fallback.body, context.grantClass ?? "hydration")
        : fallback.body;
    return { title, body };
  }

  return fallback;
}
