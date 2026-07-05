import { GOOGLE_DRIVE_FILE_SCOPE } from "@paperclipai/shared";
import type { GoogleDriveOAuthClientConfig } from "../auth/google-drive-oauth.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";

export type GoogleOAuthTokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
};

export type GoogleOAuthSecretMaterial = {
  type: "google_oauth";
  clientId: string;
  clientSecret: string;
  refreshToken?: string;
};

export type GoogleOAuthSecretMaterialWithRefresh = GoogleOAuthSecretMaterial & {
  refreshToken: string;
};

export function parseGoogleOAuthSecretMaterial(raw: string): GoogleOAuthSecretMaterial | null {
  try {
    const parsed = JSON.parse(raw) as Partial<GoogleOAuthSecretMaterial>;
    if (parsed.type !== "google_oauth") return null;
    if (!parsed.clientId?.trim() || !parsed.clientSecret?.trim()) return null;
    const material: GoogleOAuthSecretMaterial = {
      type: "google_oauth",
      clientId: parsed.clientId.trim(),
      clientSecret: parsed.clientSecret.trim(),
    };
    if (parsed.refreshToken?.trim()) {
      material.refreshToken = parsed.refreshToken.trim();
    }
    return material;
  } catch {
    return null;
  }
}

export function parseGoogleOAuthSecretMaterialWithRefresh(
  raw: string,
): GoogleOAuthSecretMaterialWithRefresh | null {
  const material = parseGoogleOAuthSecretMaterial(raw);
  if (!material?.refreshToken) return null;
  return {
    ...material,
    refreshToken: material.refreshToken,
  };
}

export function googleOAuthSecretMaterialJson(material: GoogleOAuthSecretMaterial): string {
  return JSON.stringify(material);
}

export type GoogleUserInfo = {
  sub: string;
  email: string;
};

async function postTokenRequest(
  body: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<GoogleOAuthTokenResponse> {
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body).toString(),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Google token request failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  return (await response.json()) as GoogleOAuthTokenResponse;
}

export async function exchangeGoogleDriveAuthorizationCode(input: {
  code: string;
  redirectUri: string;
  client: GoogleDriveOAuthClientConfig;
  fetchFn?: typeof fetch;
}): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
}> {
  const fetchFn = input.fetchFn ?? fetch;
  const token = await postTokenRequest(
    {
      code: input.code,
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
    },
    fetchFn,
  );
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token?.trim() ?? null,
    expiresIn: token.expires_in,
    scope: token.scope ?? GOOGLE_DRIVE_FILE_SCOPE,
  };
}

export async function refreshGoogleDriveAccessToken(input: {
  refreshToken: string;
  client: GoogleDriveOAuthClientConfig;
  fetchFn?: typeof fetch;
}): Promise<{
  accessToken: string;
  expiresIn: number;
  scope: string;
}> {
  const fetchFn = input.fetchFn ?? fetch;
  const token = await postTokenRequest(
    {
      refresh_token: input.refreshToken,
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      grant_type: "refresh_token",
    },
    fetchFn,
  );
  return {
    accessToken: token.access_token,
    expiresIn: token.expires_in,
    scope: token.scope ?? GOOGLE_DRIVE_FILE_SCOPE,
  };
}

export async function fetchGoogleUserInfo(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<GoogleUserInfo> {
  const response = await fetchFn(USERINFO_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Google userinfo failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  const body = (await response.json()) as { sub?: string; email?: string };
  if (!body.sub?.trim() || !body.email?.trim()) {
    throw new Error("Google userinfo response missing sub or email");
  }
  return {
    sub: body.sub.trim(),
    email: body.email.trim(),
  };
}
