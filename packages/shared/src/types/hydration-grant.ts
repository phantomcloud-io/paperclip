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
}
