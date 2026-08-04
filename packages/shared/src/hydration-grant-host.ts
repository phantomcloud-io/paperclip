/**
 * Shared Gate C host helpers — used by browser-access mint and confirmation
 * payload Zod (keep one copy so issuerMac / Nest remints agree).
 */

/**
 * Hostname only — strips scheme/path/port. Matches Nest
 * `normalizeHydrationGrantHost` (api hydration-grant.verify.ts).
 */
export function normalizeHydrationGrantHost(raw: string): string | null {
  let h = raw.trim().toLowerCase();
  h = h.replace(/^https?:\/\//, "");
  h = h.split("/")[0] ?? "";
  h = h.split(":")[0] ?? "";
  if (!h || h.includes(" ") || h.includes("@")) return null;
  return h;
}

/**
 * Temporary Nest-compatible binding when agents omit siteBindingIds but send
 * host. WHY: Nest parseHydrationGrantClaims still requires non-empty
 * siteBindingIds; Gate C primary allowlist is claims.host — this slug is not
 * an Authorized Application and must never be `google-web`.
 *
 * Example: drive.google.com → site-drive-google-com
 */
export function hostToSiteBindingSlug(host: string): string | null {
  const normalized = normalizeHydrationGrantHost(host);
  if (!normalized) return null;
  return `site-${normalized.replace(/\./g, "-")}`;
}
