import { createPrivateKey, sign as signWithKey } from "node:crypto";
import type { DeploymentMode } from "@paperclipai/shared";
import { parseBooleanEnv } from "./google-oauth.js";

export type AppleOAuthProviderConfig = {
  clientId: string;
  clientSecret: string;
  appBundleIdentifier?: string;
};

export type ResolveAppleOAuthConfigInput = {
  deploymentMode: DeploymentMode;
};

// Apple caps client-secret JWTs at 6 months (15777000s). The secret is minted
// at server boot, so a process must restart at least once inside this window;
// hosted deploys redeploy far more often than that.
const APPLE_CLIENT_SECRET_TTL_SECONDS = 180 * 24 * 60 * 60;
const APPLE_AUDIENCE = "https://appleid.apple.com";

export type AppleClientSecretInput = {
  teamId: string;
  keyId: string;
  clientId: string;
  privateKeyPem: string;
  nowSeconds?: number;
};

/**
 * Apple's OAuth "client secret" is not a static string: it is an ES256 JWT
 * signed with the Sign in with Apple key (.p8) from the developer portal.
 */
export function generateAppleClientSecret(input: AppleClientSecretInput): string {
  const header = { alg: "ES256", kid: input.keyId, typ: "JWT" };
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const payload = {
    iss: input.teamId,
    iat,
    exp: iat + APPLE_CLIENT_SECRET_TTL_SECONDS,
    aud: APPLE_AUDIENCE,
    sub: input.clientId,
  };

  const signingInput = [header, payload]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const key = createPrivateKey(input.privateKeyPem);
  // JWT ES256 requires the raw r||s signature form, not DER.
  const signature = signWithKey("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${signature.toString("base64url")}`;
}

/** Accepts base64-wrapped PEM (env-file safe) or raw PEM with real/escaped newlines. */
function resolveApplePrivateKeyPem(): string | null {
  const base64 = process.env.APPLE_PRIVATE_KEY_BASE64?.trim();
  if (base64) {
    return Buffer.from(base64, "base64").toString("utf8");
  }

  const raw = process.env.APPLE_PRIVATE_KEY;
  if (!raw?.trim()) return null;
  return raw.includes("\\n") ? raw.replaceAll("\\n", "\n") : raw;
}

/** Paperclip's Sign in with Apple application identity (platform-level, not per-company). */
export function resolveApplePlatformOAuthCredentials(): {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKeyPem: string;
} | null {
  const clientId = process.env.APPLE_CLIENT_ID?.trim() || "";
  const teamId = process.env.APPLE_TEAM_ID?.trim() || "";
  const keyId = process.env.APPLE_KEY_ID?.trim() || "";
  const privateKeyPem = resolveApplePrivateKeyPem();

  if (!clientId || !teamId || !keyId || !privateKeyPem) return null;

  return { clientId, teamId, keyId, privateKeyPem };
}

export function resolveAppleOAuthProviderConfig(
  input: ResolveAppleOAuthConfigInput,
): AppleOAuthProviderConfig | null {
  if (input.deploymentMode !== "authenticated") return null;

  const enabledOverride = parseBooleanEnv(process.env.PAPERCLIP_APPLE_SSO_ENABLED);
  if (enabledOverride === false) return null;

  const credentials = resolveApplePlatformOAuthCredentials();
  if (!credentials) return null;

  let clientSecret: string;
  try {
    clientSecret = generateAppleClientSecret({
      teamId: credentials.teamId,
      keyId: credentials.keyId,
      clientId: credentials.clientId,
      privateKeyPem: credentials.privateKeyPem,
    });
  } catch (error) {
    // Credentials are present but unusable: fail loud instead of silently
    // hiding the Apple sign-in button on a misconfigured instance.
    throw new Error(
      "Apple SSO is configured but APPLE_PRIVATE_KEY(_BASE64) is not a valid Sign in with Apple key: " +
      (error instanceof Error ? error.message : String(error)),
    );
  }

  // Native Sign in with Apple identity tokens carry the app bundle ID as
  // audience (not the Services ID); needed for the mobile app's idToken flow.
  const appBundleIdentifier = process.env.APPLE_APP_BUNDLE_IDENTIFIER?.trim() || undefined;

  return {
    clientId: credentials.clientId,
    clientSecret,
    ...(appBundleIdentifier ? { appBundleIdentifier } : {}),
  };
}

export function isAppleOAuthConfigured(input: ResolveAppleOAuthConfigInput): boolean {
  return resolveAppleOAuthProviderConfig(input) !== null;
}
