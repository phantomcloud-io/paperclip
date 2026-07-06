import { GOOGLE_DRIVE_OAUTH_SCOPE_STRING } from "@paperclipai/shared";
import { resolveGooglePlatformOAuthCredentials } from "./google-oauth.js";

export type GoogleDriveOAuthClientConfig = {
  clientId: string;
  clientSecret: string;
};

/**
 * Paperclip's Google OAuth application — same platform identity as SSO
 * (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`). Company Drive connections
 * store per-company refresh tokens separately.
 */
export function resolveGoogleDriveOAuthClientConfig(): GoogleDriveOAuthClientConfig | null {
  return resolveGooglePlatformOAuthCredentials();
}

export function isGoogleDriveOAuthConfigured(): boolean {
  return resolveGoogleDriveOAuthClientConfig() !== null;
}

export function googleDriveOAuthRedirectUri(publicBaseUrl: string, companyId: string): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return `${base}/api/companies/${companyId}/integrations/google/oauth/callback`;
}

export function buildGoogleDriveAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scope?: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: input.scope ?? GOOGLE_DRIVE_OAUTH_SCOPE_STRING,
    access_type: "offline",
    include_granted_scopes: "true",
    prompt: "consent",
    state: input.state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}
