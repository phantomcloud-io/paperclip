import { createHmac, timingSafeEqual } from "node:crypto";
import { resolvePaperclipInstanceId } from "./home-paths.js";

/**
 * Company-scoped JWT for Proxy mobile plugin HTTP (`auth: "proxy"`).
 *
 * Issued after a board better-auth session proves membership for `companyId`.
 * Clients send `Authorization: Bearer <token>` instead of relying on RN Cookie
 * forwarding. Distinct audience/typ from agent JWTs so the two cannot confuse.
 */

export interface ProxyPluginJwtClaims {
  sub: string;
  company_id: string;
  typ: "proxy_plugin";
  iat: number;
  exp: number;
  iss?: string;
  aud?: string;
  instance_id?: string;
}

const JWT_ALGORITHM = "HS256";
const TOKEN_TYP = "proxy_plugin" as const;
const DEFAULT_AUDIENCE = "proxy-plugin";
const DEFAULT_ISSUER = "paperclip";
/** 12h — long enough for a mobile session day without sticky board cookies. */
const DEFAULT_TTL_SECONDS = 60 * 60 * 12;

function parseNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function jwtConfig() {
  const secret = process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() || process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) return null;

  return {
    secret,
    ttlSeconds: parseNumber(process.env.PAPERCLIP_PROXY_PLUGIN_JWT_TTL_SECONDS, DEFAULT_TTL_SECONDS),
    issuer: process.env.PAPERCLIP_PROXY_PLUGIN_JWT_ISSUER ?? DEFAULT_ISSUER,
    audience: process.env.PAPERCLIP_PROXY_PLUGIN_JWT_AUDIENCE ?? DEFAULT_AUDIENCE,
    instanceId: resolvePaperclipInstanceId(),
  };
}

/** Domain-separated from agent JWTs (`jwt:…`) so key material is not reused across token classes. */
function deriveCompanySigningKey(masterSecret: string, companyId: string, instanceId: string): string {
  return createHmac("sha256", masterSecret).update(`proxy-jwt:${instanceId}:${companyId}`).digest("hex");
}

function base64UrlEncode(value: string) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function base64UrlDecode(value: string) {
  return Buffer.from(value, "base64url").toString("utf8");
}

function signPayload(secret: string, signingInput: string) {
  return createHmac("sha256", secret).update(signingInput).digest("base64url");
}

function parseJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function safeCompare(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createProxyPluginJwt(userId: string, companyId: string): string | null {
  const config = jwtConfig();
  if (!config) return null;

  const now = Math.floor(Date.now() / 1000);
  const claims: ProxyPluginJwtClaims = {
    sub: userId,
    company_id: companyId,
    typ: TOKEN_TYP,
    iat: now,
    exp: now + config.ttlSeconds,
    iss: config.issuer,
    aud: config.audience,
    instance_id: config.instanceId,
  };

  const header = { alg: JWT_ALGORITHM, typ: "JWT" };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claims))}`;
  const signingKey = deriveCompanySigningKey(config.secret, companyId, config.instanceId);
  const signature = signPayload(signingKey, signingInput);
  return `${signingInput}.${signature}`;
}

export function verifyProxyPluginJwt(token: string): ProxyPluginJwtClaims | null {
  if (!token) return null;
  const config = jwtConfig();
  if (!config) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, claimsB64, signature] = parts;

  const header = parseJson(base64UrlDecode(headerB64));
  if (!header || header.alg !== JWT_ALGORITHM) return null;

  const claims = parseJson(base64UrlDecode(claimsB64));
  if (!claims) return null;

  if (claims.typ !== TOKEN_TYP) return null;

  const claimedCompanyId = typeof claims.company_id === "string" ? claims.company_id : null;
  if (!claimedCompanyId) return null;

  const signingInput = `${headerB64}.${claimsB64}`;
  const perCompanyKey = deriveCompanySigningKey(config.secret, claimedCompanyId, config.instanceId);
  const perCompanySig = signPayload(perCompanyKey, signingInput);
  if (!safeCompare(signature, perCompanySig)) return null;

  const sub = typeof claims.sub === "string" ? claims.sub : null;
  const iat = typeof claims.iat === "number" ? claims.iat : null;
  const exp = typeof claims.exp === "number" ? claims.exp : null;
  if (!sub || !iat || !exp) return null;

  const now = Math.floor(Date.now() / 1000);
  if (exp < now) return null;

  const issuer = typeof claims.iss === "string" ? claims.iss : undefined;
  const audience = typeof claims.aud === "string" ? claims.aud : undefined;
  if (issuer && issuer !== config.issuer) return null;
  if (audience && audience !== config.audience) return null;

  const instanceClaim = typeof claims.instance_id === "string" ? claims.instance_id : undefined;
  if (instanceClaim && instanceClaim !== config.instanceId) return null;

  return {
    sub,
    company_id: claimedCompanyId,
    typ: TOKEN_TYP,
    iat,
    exp,
    ...(issuer ? { iss: issuer } : {}),
    ...(audience ? { aud: audience } : {}),
    ...(instanceClaim ? { instance_id: instanceClaim } : {}),
  };
}

export function proxyPluginJwtTtlSeconds(): number {
  return jwtConfig()?.ttlSeconds ?? DEFAULT_TTL_SECONDS;
}
