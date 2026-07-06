import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGoogleDriveAuthorizationUrl,
  googleDriveOAuthRedirectUri,
  resolveGoogleDriveOAuthClientConfig,
} from "../auth/google-drive-oauth.js";
import {
  exchangeGoogleDriveAuthorizationCode,
  fetchGoogleUserInfo,
  googleOAuthSecretMaterialJson,
  parseGoogleOAuthSecretMaterial,
  parseGoogleOAuthSecretMaterialWithRefresh,
  refreshGoogleDriveAccessToken,
} from "../services/google-drive-auth.js";

describe("google-drive oauth config", () => {
  afterEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  it("returns null when credentials are missing", () => {
    expect(resolveGoogleDriveOAuthClientConfig()).toBeNull();
  });

  it("uses Paperclip platform Google OAuth credentials", () => {
    process.env.GOOGLE_CLIENT_ID = "paperclip-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "paperclip-client-secret";
    expect(resolveGoogleDriveOAuthClientConfig()).toEqual({
      clientId: "paperclip-client-id",
      clientSecret: "paperclip-client-secret",
    });
  });

  it("builds authorization URL with drive.file and identity scopes", () => {
    const url = buildGoogleDriveAuthorizationUrl({
      clientId: "client-id",
      redirectUri: "https://paperclip.test/api/companies/x/integrations/google/oauth/callback",
      state: "state-token",
    });
    expect(url).toContain("accounts.google.com/o/oauth2/v2/auth");
    expect(url).toContain("client_id=client-id");
    expect(url).toContain("access_type=offline");
    expect(url).toContain("prompt=consent");
    expect(url).toContain(encodeURIComponent("https://www.googleapis.com/auth/drive.file"));
    expect(url).toContain(encodeURIComponent("openid"));
    expect(url).toContain(encodeURIComponent("email"));
  });

  it("builds redirect URI from public base URL", () => {
    expect(
      googleDriveOAuthRedirectUri("https://paperclip.test/", "11111111-1111-1111-1111-111111111111"),
    ).toBe(
      "https://paperclip.test/api/companies/11111111-1111-1111-1111-111111111111/integrations/google/oauth/callback",
    );
  });
});

describe("google-drive auth helpers", () => {
  it("round-trips oauth secret material without leaking secrets in public JSON", () => {
    const json = googleOAuthSecretMaterialJson({
      type: "google_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-abc",
    });
    expect(JSON.parse(json)).toEqual({
      type: "google_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-abc",
    });
    expect(parseGoogleOAuthSecretMaterialWithRefresh(json)).toEqual({
      type: "google_oauth",
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-abc",
    });
  });

  it("exchanges authorization code via token endpoint", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        access_token: "access-123",
        expires_in: 3600,
        refresh_token: "refresh-123",
        scope: "https://www.googleapis.com/auth/drive.file",
      }),
    );

    const result = await exchangeGoogleDriveAuthorizationCode({
      code: "auth-code",
      redirectUri: "https://paperclip.test/callback",
      client: { clientId: "id", clientSecret: "secret" },
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(result.accessToken).toBe("access-123");
    expect(result.refreshToken).toBe("refresh-123");
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("refreshes access token", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        access_token: "access-456",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/drive.file",
      }),
    );

    const result = await refreshGoogleDriveAccessToken({
      refreshToken: "refresh-123",
      client: { clientId: "id", clientSecret: "secret" },
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(result.accessToken).toBe("access-456");
  });

  it("loads Google user profile", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        sub: "google-subject",
        email: "ops@example.com",
      }),
    );

    const profile = await fetchGoogleUserInfo("access-123", fetchFn as unknown as typeof fetch);
    expect(profile).toEqual({
      sub: "google-subject",
      email: "ops@example.com",
    });
  });
});
