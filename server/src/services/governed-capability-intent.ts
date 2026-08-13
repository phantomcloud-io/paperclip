/**
 * Track C2 — detect governed application/capability intent from natural language.
 *
 * Emits semantic application + capability requirements (provider-neutral).
 * Never emits DNS hosts or opaque binding ids as application identity.
 *
 * Google Drive / document.create is the north-star fixture, not a Catalog enum.
 */

export type GovernedCapabilityApplicationHint = {
  primitiveId?: string;
  displayName?: string;
  authorizedApplicationId?: string;
};

export type GovernedCapabilityIntent = {
  application: GovernedCapabilityApplicationHint;
  requiredCapabilityClasses: string[];
  operationHint: string;
  /** Deterministic task title for durable work. */
  title: string;
  /** Founder utterance carried into the issue description. */
  description: string;
};

const CLOUD_DRIVE_LABEL_RE =
  /\b(?:google\s+drive|gdrive|cloud\s+drive)\b/i;
const CREATE_DOCUMENT_RE =
  /\b(?:create|make|draft|write|open)\b[\s\S]{0,40}\b(?:a\s+)?(?:document|doc|file|sheet|slides?)\b/i;
const SHARE_DOCUMENT_RE =
  /\bshare\b[\s\S]{0,60}\b(?:document|doc|file|it|that)\b/i;
const EMAIL_SEND_RE =
  /\b(?:email|e-mail|mail|send)\b[\s\S]{0,80}\b(?:link|message|it|that|alex|them|him|her)\b/i;
const EMAIL_APP_HINT_RE = /\b(?:gmail|email|e-mail|outlook|mail)\b/i;

/**
 * Detect executable governed-capability intent.
 * Returns null when the utterance is not a governed-app produce request.
 */
export function detectGovernedCapabilityIntent(
  utterance: string,
): GovernedCapabilityIntent | null {
  const text = utterance.trim();
  if (!text || text.length > 600) return null;

  // Share before create when both could match ("create and share").
  if (CLOUD_DRIVE_LABEL_RE.test(text) && SHARE_DOCUMENT_RE.test(text)) {
    return {
      application: {
        primitiveId: "CloudDriveApp",
        displayName: "Google Drive",
      },
      requiredCapabilityClasses: ["navigate", "sensitive"],
      operationHint: "document.share",
      title: "Share document in Google Drive",
      description: text,
    };
  }

  if (CLOUD_DRIVE_LABEL_RE.test(text) && CREATE_DOCUMENT_RE.test(text)) {
    return {
      application: {
        primitiveId: "CloudDriveApp",
        displayName: "Google Drive",
      },
      requiredCapabilityClasses: ["navigate", "interact"],
      operationHint: "document.create",
      title: "Create document in Google Drive",
      description: text,
    };
  }

  // Generic "create a document" without Drive label — still CloudDriveApp
  // semantics when the produce verbs + document noun appear alone as SaaS work.
  // Prefer explicit Drive north-star; leave bare "create a document" undetected
  // to avoid over-claiming (scoping conversation stays available).
  if (
    CREATE_DOCUMENT_RE.test(text) &&
    /\b(?:in|on|via|using|with)\s+google\s+drive\b/i.test(text)
  ) {
    return {
      application: {
        primitiveId: "CloudDriveApp",
        displayName: "Google Drive",
      },
      requiredCapabilityClasses: ["navigate", "interact"],
      operationHint: "document.create",
      title: "Create document in Google Drive",
      description: text,
    };
  }

  if (EMAIL_SEND_RE.test(text) && EMAIL_APP_HINT_RE.test(text)) {
    return {
      application: {
        primitiveId: "EmailApp",
        displayName: "Email",
      },
      requiredCapabilityClasses: ["navigate", "sensitive"],
      operationHint: "message.send",
      title: "Send email message",
      description: text,
    };
  }

  return null;
}

/** Structured requirement Judgment hands the Catalog resolver (C1 contract). */
export function toCatalogResolveRequirement(
  intent: GovernedCapabilityIntent,
): {
  application: GovernedCapabilityApplicationHint;
  requiredCapabilityClasses: string[];
  operationHint: string;
} {
  return {
    application: { ...intent.application },
    requiredCapabilityClasses: [...intent.requiredCapabilityClasses],
    operationHint: intent.operationHint,
  };
}
