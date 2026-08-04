/**
 * Lock-screen / shade copy. Uses operator-facing titles only — never prompt
 * text, credentials, grant payloads, or other secrets.
 *
 * Security-sensitive shade layout (iOS):
 *   TIME-SENSITIVE  (system badge via interruptionLevel)
 *   Access Requested
 *   We need {site} access to complete this task.
 */

export type PushNotificationCategoryKey =
  | "info_needed"
  | "proposed_work"
  | "work_ready"
  | "action_confirmation"
  | "security_sensitive";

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
};

export function buildNotificationCopy(
  category: PushNotificationCategoryKey,
  context: PushCopyContext = {},
): { title: string; body: string } {
  const fallback = GENERIC_COPY[category];

  if (category === "security_sensitive") {
    const access = deriveAccessLabel(context.interactionTitle);
    if (access) {
      return {
        title: "Access Requested",
        body: `We need ${access} access to complete this task.`,
      };
    }
    const issueHint =
      typeof context.issueIdentifier === "string" && context.issueIdentifier.trim()
        ? context.issueIdentifier.trim()
        : null;
    if (issueHint) {
      return {
        title: "Access Requested",
        body: `We need access for ${issueHint} to complete this task.`,
      };
    }
    return fallback;
  }

  if (category === "action_confirmation") {
    const title =
      typeof context.interactionTitle === "string" && context.interactionTitle.trim()
        ? context.interactionTitle.trim().slice(0, 60)
        : fallback.title;
    return { title, body: fallback.body };
  }

  return fallback;
}
