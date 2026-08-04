/**
 * Canonical `HydrationGrant` shape for browser-takeover/session-hydration
 * approvals (see docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md, "Next
 * slice: grant-carrying approvals"). Lives here, not in the
 * `phantomagent-plugin-paperclip` plugin package, so both the plugin
 * (`hydration-grant.ts`, which issues these) and `server/` (which forwards
 * them onto outbound run-task metadata, `phantom-run-metadata.ts`) import
 * one canonical type instead of hand-mirroring it independently -- `server/`
 * has no runtime-isolation reason not to depend on `@paperclipai/shared`
 * (it already does, normally), unlike a plugin *worker*, which only depends
 * on `@paperclipai/plugin-sdk` at runtime and mirrors small enums locally
 * for that reason alone.
 *
 * Freeze claims + `issuerMac` (SEC-DEC-707 / Nest Phase 2 consume): Nest
 * verifies HMAC-SHA256 (`PAPERCLIP_HYDRATION_GRANT_HMAC_KEY`) over canonical
 * claims. Device P-256 `signature` is NOT Nest issuer trust.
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
  /** Device Face-ID signature over HydrationGrantRequest (not Nest issuer trust). */
  signature: string;
  /** Application authority binding — required for Phantom consume. */
  applicationClientId: string;
  /** Runtime subject — at least one of browserRuntimeId / executionId required. */
  browserRuntimeId?: string | null;
  executionId?: string | null;
  /** Allowed hydrate operation (first slice: hydrate_profile). */
  allowedOperation: string;
  /**
   * Optional navigate hostname from browser-access (e.g. drive.google.com).
   * IssuerMac-bound when present — Nest Gate C spends from claims.host.
   * Opaque siteBindingIds are not hosts; do not invent google-web.
   */
  host?: string | null;
  /**
   * Paperclip→Phantom issuer MAC over canonical claims (excludes issuerMac +
   * device signature). HMAC-SHA256 with PAPERCLIP_HYDRATION_GRANT_HMAC_KEY.
   */
  issuerMac: string;
}
