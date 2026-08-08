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
 * SEC-DEC-712 grant class domain separator. `hydration` is today's only live
 * class; `federated_cred` / `cli_cred` are reserved for the Application
 * Authentication Plane. This issuer emits exactly one class (`hydration`) —
 * new classes extend the enum, never overload an existing value. Mirrors
 * Nest HydrationGrantType (hydration-grant.types.ts) and the canonical
 * @paperclipai/shared HydrationGrantType (mirrored, not imported — plugin
 * workers only depend on @paperclipai/plugin-sdk at runtime, same convention
 * as BrowserHydrationRiskTier above).
 */
export const HYDRATION_GRANT_TYPE_VALUES = ["hydration", "federated_cred", "cli_cred"] as const;

export type HydrationGrantType = (typeof HYDRATION_GRANT_TYPE_VALUES)[number];

export const HYDRATION_GRANT_TYPE_HYDRATION = "hydration";

/** Only payload schema version this issuer emits (SEC-DEC-712). */
export const HYDRATION_GRANT_SUPPORTED_VERSION = 1;

export function isHydrationGrantTypeValue(value: unknown): value is HydrationGrantType {
  return typeof value === "string" && (HYDRATION_GRANT_TYPE_VALUES as readonly string[]).includes(value);
}

/**
 * SEC-DEC-712 Phase-1 emit flag. Default OFF: issued grants carry today's
 * exact bytes — no `type`/`v` key anywhere in claims or issuerMac bytes, so
 * deploying this code changes nothing. ON: claims carry type='hydration',
 * v=1 and both are inside the issuerMac bytes. Flip ONLY after the Nest
 * verify-side (api#386, PR-A) is deployed and verified — Paperclip and Nest
 * deploy independently, and emitting `type` into the MAC bytes before the
 * Nest canonicalizer knows the fields would fail MAC verification on every
 * new grant (an outage, not a migration). The flag turns that fragile
 * cross-repo deploy-order dependency into an operator-controlled,
 * reversible flip.
 *
 * Parsing: the trimmed value must equal lowercase 'true'. Whitespace padding
 * (' true', 'true\n' from YAML/copy-paste) is tolerated DELIBERATELY — the
 * dangerous failure mode for this flag is an operator believing Phase-1
 * emission is ON while a padded value silently left it OFF, so "confirmed
 * full issuer coverage" (the Phase-2 drain-clock start, SEC-DEC-712) would
 * rest on a false premise. All other values, including case variants
 * ('TRUE', '1', 'yes'), stay OFF so a typo cannot flip emission ON before
 * api#386 is deployed and break every new grant. Mirrors Nest's
 * PHANTOM_GRANT_TYPE_ENFORCED parse semantics (hydration-grant.verify.ts).
 */
export const PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV = "PAPERCLIP_GRANT_TYPE_EMIT_ENABLED";

export function isGrantTypeEmitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]?.trim() === "true";
}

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
  /**
   * SEC-DEC-712 grant class discriminator, device-signed once proxy-mobile
   * PR-C ships (the approval UI displays the class being signed). Optional:
   * today's phones sign requests without the pair, and those signatures must
   * keep verifying byte-identically (omit-when-absent in the canonicalizer).
   * When present, the pair is all-or-nothing and must be exactly
   * hydration/v1 for this issuance path — asserted fail-closed in
   * buildHydrationGrant.
   */
  type?: HydrationGrantType;
  /** Payload schema version, independent of `type` — same pairing rule. */
  v?: number;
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
  /**
   * SEC-DEC-712 grant type/version discriminator, emitted behind
   * PAPERCLIP_GRANT_TYPE_EMIT_ENABLED (default OFF). Optional so Phase 1–2
   * pre-discriminator grants keep their exact bytes (Nest compat-resolves a
   * missing pair to `hydration`). When present, both fields are inside the
   * issuerMac bytes and MUST survive every persist/forward layer — the
   * canonical @paperclipai/shared HydrationGrant + hydrationGrantSchema
   * carry them, because that zod schema strips unknown keys on the
   * persist/wake-forward path and stripping them would break Nest MAC
   * verification.
   */
  type?: HydrationGrantType;
  /** Payload schema version, independent of `type` (SEC-DEC-712). */
  v?: number;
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
  // SEC-DEC-712: omit optional `type`/`v` when absent so signatures from
  // today's phones (no discriminator) keep verifying byte-identically
  // (Phase 1–2 compat — same omit-when-absent pattern as the issuerMac
  // canonicalizer's `host`). Placement rule for THIS function: unlike the
  // issuerMac claims canonicalizer (alphabetical key order), this
  // canonicalizer's convention is fixed declaration order — optional
  // discriminator fields APPEND after `signedAt`, `type` then `v` (`v` last,
  // matching the claims canonicalizer). proxy-mobile PR-C must mirror this
  // exact placement byte-for-byte or every device signature breaks. The pair
  // is all-or-nothing, but that is enforced at issuance
  // (buildHydrationGrant), not here — the canonicalizer encodes exactly what
  // is present. `v` guard is Number.isInteger, matching the issuerMac
  // canonicalizer and Nest parse semantics.
  const type =
    typeof request.type === "string" && request.type.trim().length > 0
      ? request.type.trim()
      : undefined;
  const v =
    typeof request.v === "number" && Number.isInteger(request.v)
      ? request.v
      : undefined;
  return JSON.stringify({
    interactionId: request.interactionId,
    profileId: request.profileId,
    siteBindingIds: [...request.siteBindingIds].sort(),
    allowedRuntimeRegion: request.allowedRuntimeRegion,
    allowedCapabilities: [...request.allowedCapabilities].sort(),
    nonce: request.nonce,
    signedAt: request.signedAt,
    ...(type ? { type } : {}),
    ...(v !== undefined ? { v } : {}),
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
  // Omit optional `type`/`v` when absent so pre-discriminator issuerMac bytes
  // still verify. When present, insert alphabetically — `type` after
  // siteBindingIds, `v` after `type` (last key). This MUST match Nest's
  // canonicalizeHydrationGrantForIssuerMac (hydration-grant.canonicalize.ts)
  // byte-for-byte (SEC-DEC-712). The pair is all-or-nothing, but that is
  // enforced at issuance (buildHydrationGrant) and the Nest verify seam, not
  // here — the canonicalizer encodes exactly what is present.
  // `v` guard is Number.isInteger to match Nest parseHydrationGrantClaims —
  // Nest's canonicalizer uses Number.isInteger as well.
  const type =
    typeof claims.type === "string" && claims.type.trim().length > 0
      ? claims.type.trim()
      : undefined;
  const v =
    typeof claims.v === "number" && Number.isInteger(claims.v)
      ? claims.v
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
    ...(type ? { type } : {}),
    ...(v !== undefined ? { v } : {}),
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
  | {
      ok: false;
      error: string;
      /**
       * Structured discriminant for the SEC-DEC-712 issuance-side class
       * assertion, so verifyAndBuildHydrationGrant can map it to a distinct
       * reason without string-matching (the legacy error.includes()
       * classification there is not a pattern to extend).
       */
      reason?: "grant_class_mismatch";
    };

export type BuildHydrationGrantFreezeInput = {
  applicationClientId: string;
  browserRuntimeId?: string | null;
  executionId?: string | null;
  allowedOperation?: string;
  hmacKey: string;
  /**
   * Env override for tests only — defaults to process.env. Read for
   * PAPERCLIP_GRANT_TYPE_EMIT_ENABLED (SEC-DEC-712 Phase-1 emit).
   */
  env?: NodeJS.ProcessEnv;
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

  // SEC-DEC-712 issuance-side class assertion: a request signed for a
  // different grant class must never be issued as a hydration grant — the
  // device signature binds request.type, so honoring a federated_cred /
  // cli_cred (or unknown-version) request here would launder a human
  // approval for one class into a grant of another. Fail closed. An absent
  // pair is today's phones (Phase 1–2 compat): proceed — the request-level
  // binding arrives with proxy-mobile PR-C, and the issued grant's class is
  // the issuer's decision (emit flag below) either way.
  if (request.type !== undefined || request.v !== undefined) {
    if (request.type === undefined || request.v === undefined) {
      return {
        ok: false,
        reason: "grant_class_mismatch",
        error: "request.type and request.v are an all-or-nothing pair",
      };
    }
    if (request.type !== HYDRATION_GRANT_TYPE_HYDRATION) {
      return {
        ok: false,
        reason: "grant_class_mismatch",
        error: `request.type must be "${HYDRATION_GRANT_TYPE_HYDRATION}" for hydration grant issuance (got "${request.type}")`,
      };
    }
    if (request.v !== HYDRATION_GRANT_SUPPORTED_VERSION) {
      return {
        ok: false,
        reason: "grant_class_mismatch",
        error: `request.v must be ${HYDRATION_GRANT_SUPPORTED_VERSION} for hydration grant issuance (got ${request.v})`,
      };
    }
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

  // SEC-DEC-712 Phase-1 emit (issuer side): the grant class is the ISSUER's
  // decision — emitted whenever the flag is ON, independent of whether the
  // request carried the pair (the request-level type is an additional
  // device-signed binding, not the source of the claim). OFF (default)
  // issues byte-identical pre-discriminator grants: no type/v key anywhere,
  // so the issuerMac bytes are exactly today's.
  const emitGrantType = isGrantTypeEmitEnabled(input.env);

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
    ...(emitGrantType
      ? { type: HYDRATION_GRANT_TYPE_HYDRATION, v: HYDRATION_GRANT_SUPPORTED_VERSION }
      : {}),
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
      reason: "invalid_signature" | "scope_exceeded" | "issuer_misconfigured" | "grant_class_mismatch";
      error: string;
    };

/**
 * The one call site real integrations (worker.ts) should use. Chains
 * verifyDeviceSignature -> buildHydrationGrant so it's structurally
 * impossible to reach a constructed HydrationGrant without the signature
 * having verified first -- buildHydrationGrant stays exported separately
 * only for direct unit testing of its scope-checking logic in isolation.
 * `reason` lets the caller map failures to distinct HTTP statuses (e.g.
 * 401 for invalid_signature, 400 for scope_exceeded /
 * grant_class_mismatch) without re-deriving which check failed.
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
    // SEC-DEC-712: a signed-for-another-class request is neither a scope
    // problem nor misconfiguration — surface it distinctly so callers can
    // fail closed with a precise error.
    if (built.reason === "grant_class_mismatch") {
      return { ok: false, reason: "grant_class_mismatch", error: built.error };
    }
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
