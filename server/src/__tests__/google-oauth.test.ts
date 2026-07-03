import { afterEach, describe, expect, it } from "vitest";
import { resolveGoogleOAuthProviderConfig } from "../auth/google-oauth.js";

const ORIGINAL_ENV = {
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  PAPERCLIP_GOOGLE_SSO_ENABLED: process.env.PAPERCLIP_GOOGLE_SSO_ENABLED,
  PAPERCLIP_GOOGLE_HD: process.env.PAPERCLIP_GOOGLE_HD,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("resolveGoogleOAuthProviderConfig", () => {
  it("returns null in local_trusted mode", () => {
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";

    expect(resolveGoogleOAuthProviderConfig({
      deploymentMode: "local_trusted",
      authDisableSignUp: false,
    })).toBeNull();
  });

  it("returns null when credentials are missing", () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;

    expect(resolveGoogleOAuthProviderConfig({
      deploymentMode: "authenticated",
      authDisableSignUp: false,
    })).toBeNull();
  });

  it("returns google provider config when credentials are present", () => {
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";

    expect(resolveGoogleOAuthProviderConfig({
      deploymentMode: "authenticated",
      authDisableSignUp: false,
      googleHd: "example.com",
    })).toEqual({
      clientId: "client-id",
      clientSecret: "client-secret",
      prompt: "select_account",
      hd: "example.com",
    });
  });

  it("honors explicit disable flag", () => {
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";
    process.env.PAPERCLIP_GOOGLE_SSO_ENABLED = "false";

    expect(resolveGoogleOAuthProviderConfig({
      deploymentMode: "authenticated",
      authDisableSignUp: false,
    })).toBeNull();
  });

  it("passes disableSignUp through to the provider config", () => {
    process.env.GOOGLE_CLIENT_ID = "client-id";
    process.env.GOOGLE_CLIENT_SECRET = "client-secret";

    expect(resolveGoogleOAuthProviderConfig({
      deploymentMode: "authenticated",
      authDisableSignUp: true,
    })).toMatchObject({
      disableSignUp: true,
    });
  });
});
