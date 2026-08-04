import { createHmac, randomUUID, verify as cryptoVerify } from "node:crypto";

/**
 * Mirrors BrowserHydrationRiskTier in @paperclipai/shared/constants.ts. Not
 * imported directly: plugin workers only depend on @paperclipai/plugin-sdk
 * at runtime (same convention worker.ts already follows for the
 * notification-category enum).
 */
export type BrowserHydrationRiskTier = "low" | "medium" | "high";

/**
 * Env key shared with Nest (`api` hydration-grant.verify.ts). Must be
 * identical on Paperclip emit and Phantom verify — fail closed when unset.
 */
export const PAPERCLIP_HYDRATION_GRANT_HMAC_ENV = "PAPERCLIP_HYDRATION_GRANT_HMAC_KEY";

/** First-slice allowed operation — matches Nest HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE. */
export const HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE = "hydrate_profile";

/**
 * What the device actually signs -- everything it was shown on the
 * ApprovalsScreen grant-request UI (proxy-mobile M3) and approved via
 * Face ID. Server-assigned fields (grantId, issuedAt, notBefore, expiresAt,
 * policyVersion, maxActivations, freeze claims, issuerMac) are deliberately
 * NOT part of what's signed: the device can't know them in advance, and
 * Paperclip (as issuer) is the one trusted to assign them once the signature
 * and scope are verified.
 */
export interface HydrationGrantRequest {
  interactionId: string;
  profileId: string;
  siteBindingIds: string[];
  allowedRuntimeRegion: string | null;
  allowedCapabilities: string[];
  /** Device-generated, prevents a captured signature from being replayed against a different request. */
  nonce: string;
  /** Device-generated ISO timestamp, at the moment of signing. */
  signedAt: string;
}

/**
 * Matches docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md's `HydrationGrant`
 * schema, and mirrors the canonical `HydrationGrant` in
 * @paperclipai/shared/types/hydration-grant.ts. Mirrored, not imported, for
 * the same reason as BrowserHydrationRiskTier above -- server/ (which has no
 * such constraint) imports the canonical version directly instead
 * (server/src/services/phantom-run-metadata.ts). `signature` is the
 * device's original signature over its `HydrationGrantRequest`, preserved
 * through construction -- Phantom's "device chain" validation (not built
 * here, see P6) checks it directly rather than trusting Paperclip's
 * forwarding alone. Nest issuer trust is `issuerMac` only (SEC-DEC-707).
 */
export interface HydrationGrant {
  grantId: string;
  issuer: "paperclip";
  deviceId: string;
  profileId: string;
  siteBindingIds: string[];
  companyId: string;
  projectId: string | null;
  allowedRuntimeRegion: string | null;
  allowedCapabilities: string[];
  issuedAt: string;
  notBefore: string;
  expiresAt: string;
  /** null = not activation-count-bounded (time window is the only bound). */
  maxActivations: number | null;
  policyVersion: number;
  nonce: string;
  signature: string;
  applicationClientId: string;
  browserRuntimeId?: string | null;
  executionId?: string | null;
  allowedOperation: string;
  /**
   * Optional navigate hostname from the approved interaction (Gate C).
   * IssuerMac-bound when present — matches Nest omit-when-absent MAC bytes.
   */
  host?: string | null;
  issuerMac: string;
}

/** The scope the interaction actually presented for approval -- a request can request no more than this. */
export interface PresentedHydrationScope {
  profileId: string;
  siteBindingIds: string[];
  allowedRuntimeRegion: string | null;
  allowedCapabilities: string[];
  /** When set, stamped onto HydrationGrant claims.host (normalized). */
  host?: string | null;
}

/**
 * Hostname only — strips scheme/path/port. Must match Nest
 * `normalizeHydrationGrantHost` (hydration-grant.verify.ts).
 */
export function normalizeHydrationGrantHost(raw: string): string | null {
  let h = raw.trim().toLowerCase();
  h = h.replace(/^https?:\/\//, "");
  h = h.split("/")[0] ?? "";
  h = h.split(":")[0] ?? "";
  if (!h || h.includes(" ") || h.includes("@")) return null;
  return h;
}

/** Temporary Nest-compatible binding: drive.google.com → site-drive-google-com (never google-web). */
export function hostToSiteBindingSlug(host: string): string | null {
  const normalized = normalizeHydrationGrantHost(host);
  if (!normalized) return null;
  return `site-${normalized.replace(/\./g, "-")}`;
}

/**
 * Fixed key order + sorted arrays so device and server agree on exactly one
 * byte sequence regardless of array-construction order (siteBindingIds/
 * allowedCapabilities are sets, not ordered lists). This exact shape is the
 * P4<->M3 cross-repo contract the plan calls out -- changing it requires a
 * matching proxy-mobile change.
 */
export function canonicalizeHydrationGrantRequest(request: HydrationGrantRequest): string {
  return JSON.stringify({
    interactionId: request.interactionId,
    profileId: request.profileId,
    siteBindingIds: [...request.siteBindingIds].sort(),
    allowedRuntimeRegion: request.allowedRuntimeRegion,
    allowedCapabilities: [...request.allowedCapabilities].sort(),
    nonce: request.nonce,
    signedAt: request.signedAt,
  });
}

/**
 * Fixed key order + sorted arrays — MUST match Nest
 * `canonicalizeHydrationGrantForIssuerMac` byte-for-byte. Excludes issuerMac
 * and device `signature`. Optional `host` is omitted when absent so pre-host
 * issuerMac bytes still verify; when present, inserted after grantId.
 */
export function canonicalizeHydrationGrantForIssuerMac(
  claims: Omit<HydrationGrant, "issuerMac" | "signature">,
): string {
  const host =
    typeof claims.host === "string" && claims.host.trim().length > 0
      ? claims.host.trim().toLowerCase()
      : undefined;
  return JSON.stringify({
    allowedCapabilities: [...claims.allowedCapabilities].sort(),
    allowedOperation: claims.allowedOperation,
    allowedRuntimeRegion: claims.allowedRuntimeRegion,
    applicationClientId: claims.applicationClientId,
    browserRuntimeId: claims.browserRuntimeId ?? null,
    companyId: claims.companyId,
    deviceId: claims.deviceId,
    executionId: claims.executionId ?? null,
    expiresAt: claims.expiresAt,
    grantId: claims.grantId,
    ...(host ? { host } : {}),
    issuedAt: claims.issuedAt,
    issuer: claims.issuer,
    maxActivations: claims.maxActivations,
    nonce: claims.nonce,
    notBefore: claims.notBefore,
    policyVersion: claims.policyVersion,
    profileId: claims.profileId,
    projectId: claims.projectId,
    siteBindingIds: [...claims.siteBindingIds].sort(),
  });
}

export function getPaperclipHydrationGrantHmacKey(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = env[PAPERCLIP_HYDRATION_GRANT_HMAC_ENV]?.trim() ?? "";
  return key.length > 0 ? key : null;
}

export function computeIssuerMac(
  claims: Omit<HydrationGrant, "issuerMac" | "signature">,
  hmacKey: string,
): string {
  const canonical = canonicalizeHydrationGrantForIssuerMac(claims);
  return createHmac("sha256", hmacKey).update(canonical, "utf8").digest("base64url");
}

/**
 * P-256 verify (matches Secure Enclave / Android Keystore's actual
 * capability -- see the "Next slice" decision in the design doc; this is
 * deliberately not ed25519, unlike this repo's cloud-upstreams.ts
 * server-to-server precedent). `signatureBase64` is the raw ECDSA signature
 * the device produced, base64-encoded for JSON transport.
 */
export function verifyDeviceSignature(
  request: HydrationGrantRequest,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const canonical = canonicalizeHydrationGrantRequest(request);
    return cryptoVerify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      publicKeyPem,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    // Malformed key material or signature bytes are a verification failure,
    // not a crash -- never let a bad input throw past this boundary.
    return false;
  }
}

interface HydrationValidityPolicy {
  notBeforeOffsetMs: number;
  expiresOffsetMs: number;
  maxActivations: number | null;
}

/**
 * Matches the risk-tier table in docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md
 * ("Low ~14 days / Medium ~7 days / High single task or hours, always fresh
 * Face ID"). High tier is activation-count-bounded (1) as well as
 * time-bounded, since "single task" is stronger than any time window alone.
 */
const VALIDITY_BY_RISK_TIER: Readonly<Record<BrowserHydrationRiskTier, HydrationValidityPolicy>> = {
  low: { notBeforeOffsetMs: 0, expiresOffsetMs: 14 * 24 * 60 * 60 * 1000, maxActivations: null },
  medium: { notBeforeOffsetMs: 0, expiresOffsetMs: 7 * 24 * 60 * 60 * 1000, maxActivations: null },
  high: { notBeforeOffsetMs: 0, expiresOffsetMs: 4 * 60 * 60 * 1000, maxActivations: 1 },
};

export type BuildHydrationGrantResult =
  | { ok: true; grant: HydrationGrant }
  | { ok: false; error: string };

export type BuildHydrationGrantFreezeInput = {
  applicationClientId: string;
  browserRuntimeId?: string | null;
  executionId?: string | null;
  allowedOperation?: string;
  hmacKey: string;
};

/**
 * Paperclip is the issuer: this assumes the caller has already verified the
 * signature (verifyDeviceSignature) and the device's revocation status --
 * neither is re-checked here, this function only enforces that the signed
 * request doesn't ask for more than the interaction actually presented, and
 * assigns the server-owned fields (including SEC-DEC-707 freeze claims +
 * issuerMac). Exported for direct unit testing of the scope-checking logic
 * in isolation (see hydration-grant.spec.ts) -- real call sites (worker.ts)
 * should use verifyAndBuildHydrationGrant below instead of calling this
 * directly, so signature verification can't accidentally be skipped.
 */
export function buildHydrationGrant(input: {
  request: HydrationGrantRequest;
  signature: string;
  deviceId: string;
  companyId: string;
  projectId: string | null;
  presented: PresentedHydrationScope;
  riskTier: BrowserHydrationRiskTier;
  policyVersion: number;
  now?: Date;
} & BuildHydrationGrantFreezeInput): BuildHydrationGrantResult {
  const { request, presented } = input;

  const applicationClientId = input.applicationClientId.trim();
  if (!applicationClientId) {
    return { ok: false, error: "applicationClientId is required for HydrationGrant issuer MAC" };
  }
  const hmacKey = input.hmacKey.trim();
  if (!hmacKey) {
    return { ok: false, error: `${PAPERCLIP_HYDRATION_GRANT_HMAC_ENV} is required for HydrationGrant issuer MAC` };
  }

  const browserRuntimeId = input.browserRuntimeId?.trim() || null;
  const executionId = input.executionId?.trim() || null;
  if (!browserRuntimeId && !executionId) {
    return { ok: false, error: "browserRuntimeId or executionId is required" };
  }

  const allowedOperation = (input.allowedOperation ?? HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE).trim();
  if (!allowedOperation) {
    return { ok: false, error: "allowedOperation is required" };
  }

  if (request.profileId !== presented.profileId) {
    return { ok: false, error: "profileId does not match the interaction's presented scope" };
  }

  const presentedSiteBindingIds = new Set(presented.siteBindingIds);
  const overScopedSiteBindingIds = request.siteBindingIds.filter((id) => !presentedSiteBindingIds.has(id));
  if (request.siteBindingIds.length === 0 || overScopedSiteBindingIds.length > 0) {
    return { ok: false, error: "siteBindingIds must be non-empty and cannot exceed what was presented for approval" };
  }

  const presentedCapabilities = new Set(presented.allowedCapabilities);
  const overScopedCapabilities = request.allowedCapabilities.filter((capability) => !presentedCapabilities.has(capability));
  if (overScopedCapabilities.length > 0) {
    return { ok: false, error: "allowedCapabilities cannot exceed what was presented for approval" };
  }
  if (request.allowedCapabilities.length === 0) {
    return { ok: false, error: "allowedCapabilities must be non-empty (Nest run-task spend rejects empty caps)" };
  }

  // Guard on the PRESENTED value, not the request's: a request carrying
  // allowedRuntimeRegion: null must not bypass this check when the
  // interaction actually presented a specific region -- null means
  // "unbounded," which is broader than any specific region, not narrower.
  if (presented.allowedRuntimeRegion !== null && request.allowedRuntimeRegion !== presented.allowedRuntimeRegion) {
    return { ok: false, error: "allowedRuntimeRegion does not match what was presented for approval" };
  }

  const now = input.now ?? new Date();
  const policy = VALIDITY_BY_RISK_TIER[input.riskTier];

  // Trim string claims before MAC so Nest parseHydrationGrantClaims (which
  // trims then re-verifies) agrees on the same byte sequence.
  const projectId =
    input.projectId === null || input.projectId === undefined
      ? null
      : input.projectId.trim() || null;
  const allowedRuntimeRegion =
    request.allowedRuntimeRegion === null || request.allowedRuntimeRegion === undefined
      ? null
      : request.allowedRuntimeRegion.trim() || null;

  // Gate C: stamp claims.host from the approved interaction when present.
  // Invalid/empty host is omitted (pre-host MAC bytes) — do not invent hosts.
  const presentedHostRaw =
    typeof presented.host === "string" && presented.host.trim().length > 0
      ? presented.host
      : null;
  const host = presentedHostRaw ? normalizeHydrationGrantHost(presentedHostRaw) : null;
  if (presentedHostRaw && !host) {
    return { ok: false, error: "presented host must be a hostname (e.g. drive.google.com)" };
  }

  const unsigned: Omit<HydrationGrant, "issuerMac" | "signature"> = {
    grantId: randomUUID(),
    issuer: "paperclip",
    deviceId: input.deviceId.trim(),
    profileId: presented.profileId.trim(),
    siteBindingIds: request.siteBindingIds.map((id) => id.trim()).filter(Boolean),
    companyId: input.companyId.trim(),
    projectId,
    allowedRuntimeRegion,
    allowedCapabilities: request.allowedCapabilities.map((c) => c.trim()).filter(Boolean),
    issuedAt: now.toISOString(),
    notBefore: new Date(now.getTime() + policy.notBeforeOffsetMs).toISOString(),
    expiresAt: new Date(now.getTime() + policy.expiresOffsetMs).toISOString(),
    maxActivations: policy.maxActivations,
    policyVersion: input.policyVersion,
    nonce: request.nonce.trim(),
    applicationClientId,
    browserRuntimeId,
    executionId,
    allowedOperation,
    ...(host ? { host } : {}),
  };

  return {
    ok: true,
    grant: {
      ...unsigned,
      signature: input.signature,
      issuerMac: computeIssuerMac(unsigned, hmacKey),
    },
  };
}

export type VerifyAndBuildHydrationGrantResult =
  | { ok: true; grant: HydrationGrant }
  | {
      ok: false;
      reason: "invalid_signature" | "scope_exceeded" | "issuer_misconfigured";
      error: string;
    };

/**
 * The one call site real integrations (worker.ts) should use. Chains
 * verifyDeviceSignature -> buildHydrationGrant so it's structurally
 * impossible to reach a constructed HydrationGrant without the signature
 * having verified first -- buildHydrationGrant stays exported separately
 * only for direct unit testing of its scope-checking logic in isolation.
 * `reason` lets the caller map failures to distinct HTTP statuses (e.g.
 * 401 for invalid_signature, 400 for scope_exceeded) without re-deriving
 * which check failed.
 */
export function verifyAndBuildHydrationGrant(input: {
  request: HydrationGrantRequest;
  signature: string;
  publicKeyPem: string;
  deviceId: string;
  companyId: string;
  projectId: string | null;
  presented: PresentedHydrationScope;
  riskTier: BrowserHydrationRiskTier;
  policyVersion: number;
  now?: Date;
} & BuildHydrationGrantFreezeInput): VerifyAndBuildHydrationGrantResult {
  if (!verifyDeviceSignature(input.request, input.signature, input.publicKeyPem)) {
    return { ok: false, reason: "invalid_signature", error: "Invalid signature" };
  }
  const built = buildHydrationGrant(input);
  if (!built.ok) {
    const issuerMisconfigured =
      built.error.includes("applicationClientId") ||
      built.error.includes(PAPERCLIP_HYDRATION_GRANT_HMAC_ENV) ||
      built.error.includes("issuer MAC");
    return {
      ok: false,
      reason: issuerMisconfigured ? "issuer_misconfigured" : "scope_exceeded",
      error: built.error,
    };
  }
  return { ok: true, grant: built.grant };
}
