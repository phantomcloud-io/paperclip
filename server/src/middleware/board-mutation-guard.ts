import type { Request, RequestHandler } from "express";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const DEFAULT_DEV_ORIGINS = [
  "http://localhost:3100",
  "http://127.0.0.1:3100",
];

function parseOrigin(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function trustedOriginsForRequest(req: Request) {
  const origins = new Set(DEFAULT_DEV_ORIGINS.map((value) => value.toLowerCase()));
  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.header("host")?.trim();
  if (host) {
    origins.add(`http://${host}`.toLowerCase());
    origins.add(`https://${host}`.toLowerCase());
  }
  // Behind some reverse proxies the Host / X-Forwarded-Host header may
  // not match the public URL (for example when TLS terminates at the
  // edge and the inbound Host is an internal service name). Trust the
  // explicitly-configured PAPERCLIP_PUBLIC_URL when it's set.
  const publicUrl = parseOrigin(process.env.PAPERCLIP_PUBLIC_URL?.trim());
  if (publicUrl) origins.add(publicUrl);
  return origins;
}

/**
 * Same mobile-origin trust source as auth/better-auth.ts's
 * deriveAuthTrustedOrigins: paperclip:// and proxy:// app schemes (always
 * trusted) plus PAPERCLIP_MOBILE_TRUSTED_ORIGINS (Expo Go dev-tunnel
 * origins, environment-specific). Kept in sync manually since this guard
 * has no access to that computed list — see PAPERCLIP_MOBILE_TRUSTED_ORIGINS
 * usage in better-auth.ts if this ever needs to change.
 */
function mobileTrustedOrigins(): string[] {
  const origins = ["paperclip://", "proxy://"];
  const mobileExtra = process.env.PAPERCLIP_MOBILE_TRUSTED_ORIGINS ?? "";
  for (const origin of mobileExtra.split(",")) {
    const trimmed = origin.trim().toLowerCase();
    if (trimmed) origins.push(trimmed);
  }
  return origins;
}

/**
 * A native app has no browser "page origin," so paperclip-mobile's
 * @better-auth/expo client cannot send a meaningful Origin/Referer header —
 * it sends this custom header on every request instead (see
 * @better-auth/expo's client.js init(). Without recognizing it, every
 * mutation (POST/PATCH/DELETE) from an authenticated mobile session 403s
 * here, silently, while reads (GET) sail through untouched — which is
 * exactly why the app can look fully live while every write quietly fails.
 */
function isTrustedExpoOrigin(req: Request): boolean {
  const expoOrigin = req.header("expo-origin")?.trim().toLowerCase();
  if (!expoOrigin) return false;
  // exp:// dev-tunnel origins carry a path suffix (e.g. /--/); paperclip://
  // does not. Prefix match covers both without needing to know which.
  return mobileTrustedOrigins().some(
    (allowed) => expoOrigin === allowed || expoOrigin.startsWith(allowed),
  );
}

function isTrustedBoardMutationRequest(req: Request) {
  const allowedOrigins = trustedOriginsForRequest(req);
  const origin = parseOrigin(req.header("origin"));
  if (origin && allowedOrigins.has(origin)) return true;

  const refererOrigin = parseOrigin(req.header("referer"));
  if (refererOrigin && allowedOrigins.has(refererOrigin)) return true;

  if (isTrustedExpoOrigin(req)) return true;

  return false;
}

export function boardMutationGuard(): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    if (req.actor.type !== "board") {
      next();
      return;
    }

    // Local-trusted mode, board bearer keys, Proxy plugin JWTs, and trusted
    // Cloud tenant calls are not browser-session requests.
    // In these modes, origin/referer headers can be absent; do not block those mutations.
    if (
      req.actor.source === "local_implicit"
      || req.actor.source === "board_key"
      || req.actor.source === "proxy_jwt"
      || req.actor.source === "cloud_tenant"
    ) {
      next();
      return;
    }

    if (!isTrustedBoardMutationRequest(req)) {
      res.status(403).json({ error: "Board mutation requires trusted browser origin" });
      return;
    }

    next();
  };
}
