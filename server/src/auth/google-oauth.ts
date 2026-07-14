import type { DeploymentMode } from "@paperclipai/shared";

export type GoogleOAuthProviderConfig = {
  clientId: string;
  clientSecret: string;
  prompt: "select_account";
  hd?: string;
};

export type ResolveGoogleOAuthConfigInput = {
  deploymentMode: DeploymentMode;
  googleHd?: string;
};

export function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  return undefined;
}

/** Paperclip's Google OAuth application identity (platform-level, not per-company). */
export function resolveGooglePlatformOAuthCredentials(): {
  clientId: string;
  clientSecret: string;
} | null {
  const clientId =
    process.env.GOOGLE_CLIENT_ID?.trim() ||
    process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() ||
    "";
  const clientSecret =
    process.env.GOOGLE_CLIENT_SECRET?.trim() ||
    process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
    "";

  if (!clientId || !clientSecret) return null;

  return { clientId, clientSecret };
}

export function resolveGoogleOAuthProviderConfig(
  input: ResolveGoogleOAuthConfigInput,
): GoogleOAuthProviderConfig | null {
  if (input.deploymentMode !== "authenticated") return null;

  const enabledOverride = parseBooleanEnv(process.env.PAPERCLIP_GOOGLE_SSO_ENABLED);
  if (enabledOverride === false) return null;

  const credentials = resolveGooglePlatformOAuthCredentials();
  if (!credentials) return null;

  const hd =
    process.env.PAPERCLIP_GOOGLE_HD?.trim() ||
    input.googleHd?.trim() ||
    undefined;

  // Do not pass disableSignUp here: email/password open signup is controlled
  // separately. Team Google SSO (with optional hd) should still allow first-time
  // Workspace users when public email signup is disabled.
  return {
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    prompt: "select_account",
    ...(hd ? { hd } : {}),
  };
}

export function isGoogleOAuthConfigured(input: ResolveGoogleOAuthConfigInput): boolean {
  return resolveGoogleOAuthProviderConfig(input) !== null;
}
