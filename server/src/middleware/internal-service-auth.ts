import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";

/**
 * internalServiceAuth — the "trusted Phantom service caller" gate for the
 * internal provider-execution lifecycle endpoints (and, later, the resolve
 * endpoint). This is a minimal WORKLOAD-identity check, deliberately NOT the
 * agent/board auth: it authenticates the Phantom control plane as a trusted
 * caller, nothing more (no tenant scope by itself).
 *
 * A valid caller presents a service key that is a member of the env allowlist
 * `PROXY_INTERNAL_SERVICE_KEYS` (CSV), via either header:
 *   - `X-Internal-Service-Key: <key>`
 *   - `Authorization: Bearer <key>`
 *
 * Fail closed: an empty/unset allowlist rejects everything. Comparison is
 * constant-time over SHA-256 digests so a mismatch does not leak timing.
 */

const SERVICE_AUTH_INVALID = "SERVICE_AUTH_INVALID";

function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time membership: hash both sides to fixed-length digests first. */
function isAllowed(candidate: string, allowlist: string[]): boolean {
  if (candidate.length === 0 || allowlist.length === 0) return false;
  const candidateDigest = digest(candidate);
  let matched = false;
  for (const allowed of allowlist) {
    const allowedDigest = digest(allowed);
    // Digests are always 32 bytes, so timingSafeEqual never throws here.
    if (timingSafeEqual(candidateDigest, allowedDigest)) matched = true;
  }
  return matched;
}

function extractPresentedKey(req: Request): string | null {
  const headerKey = req.header("x-internal-service-key");
  if (headerKey && headerKey.trim().length > 0) return headerKey.trim();
  const authHeader = req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice("bearer ".length).trim();
    if (token.length > 0) return token;
  }
  return null;
}

export type InternalServiceAuthOptions = {
  /**
   * Override the env allowlist (mainly for tests). When omitted, the allowlist
   * is read from `PROXY_INTERNAL_SERVICE_KEYS` on every request so rotation and
   * revocation take effect without a restart.
   */
  allowedKeys?: string[];
  envVar?: string;
};

export function internalServiceAuth(options: InternalServiceAuthOptions = {}): RequestHandler {
  const envVar = options.envVar ?? "PROXY_INTERNAL_SERVICE_KEYS";
  return (req: Request, res: Response, next: NextFunction) => {
    const allowlist = options.allowedKeys ?? parseAllowlist(process.env[envVar]);
    const presented = extractPresentedKey(req);
    if (!presented || !isAllowed(presented, allowlist)) {
      res.status(401).json({
        code: SERVICE_AUTH_INVALID,
        message: "Invalid or missing service credential.",
      });
      return;
    }
    next();
  };
}
