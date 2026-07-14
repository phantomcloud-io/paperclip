import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateAppleClientSecret,
  isAppleOAuthConfigured,
  resolveAppleOAuthProviderConfig,
} from "../auth/apple-oauth.js";

const ORIGINAL_ENV = {
  APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID,
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
  APPLE_KEY_ID: process.env.APPLE_KEY_ID,
  APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY,
  APPLE_PRIVATE_KEY_BASE64: process.env.APPLE_PRIVATE_KEY_BASE64,
  APPLE_APP_BUNDLE_IDENTIFIER: process.env.APPLE_APP_BUNDLE_IDENTIFIER,
  PAPERCLIP_APPLE_SSO_ENABLED: process.env.PAPERCLIP_APPLE_SSO_ENABLED,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function setConfiguredEnv() {
  process.env.APPLE_CLIENT_ID = "io.phantomagent.paperclip.web";
  process.env.APPLE_TEAM_ID = "TEAM123456";
  process.env.APPLE_KEY_ID = "KEY1234567";
  process.env.APPLE_PRIVATE_KEY = privateKeyPem;
  delete process.env.APPLE_PRIVATE_KEY_BASE64;
  delete process.env.APPLE_APP_BUNDLE_IDENTIFIER;
  delete process.env.PAPERCLIP_APPLE_SSO_ENABLED;
}

function decodeJwtSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

describe("generateAppleClientSecret", () => {
  it("produces an ES256 JWT Apple will accept", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const secret = generateAppleClientSecret({
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      clientId: "io.phantomagent.paperclip.web",
      privateKeyPem,
      nowSeconds,
    });

    const [headerSegment, payloadSegment, signatureSegment] = secret.split(".");
    expect(decodeJwtSegment(headerSegment)).toEqual({
      alg: "ES256",
      kid: "KEY1234567",
      typ: "JWT",
    });

    const payload = decodeJwtSegment(payloadSegment);
    expect(payload.iss).toBe("TEAM123456");
    expect(payload.sub).toBe("io.phantomagent.paperclip.web");
    expect(payload.aud).toBe("https://appleid.apple.com");
    expect(payload.iat).toBe(nowSeconds);
    // Apple rejects client secrets valid for more than 15777000 seconds.
    expect((payload.exp as number) - nowSeconds).toBeLessThanOrEqual(15777000);
    expect(payload.exp as number).toBeGreaterThan(nowSeconds);

    const verified = verifySignature(
      "sha256",
      Buffer.from(`${headerSegment}.${payloadSegment}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signatureSegment, "base64url"),
    );
    expect(verified).toBe(true);
  });
});

describe("resolveAppleOAuthProviderConfig", () => {
  it("returns null in local_trusted mode", () => {
    setConfiguredEnv();

    expect(resolveAppleOAuthProviderConfig({
      deploymentMode: "local_trusted",
    })).toBeNull();
  });

  it("returns null when credentials are missing", () => {
    delete process.env.APPLE_CLIENT_ID;
    delete process.env.APPLE_TEAM_ID;
    delete process.env.APPLE_KEY_ID;
    delete process.env.APPLE_PRIVATE_KEY;
    delete process.env.APPLE_PRIVATE_KEY_BASE64;

    expect(resolveAppleOAuthProviderConfig({
      deploymentMode: "authenticated",
    })).toBeNull();
  });

  it("returns apple provider config with a freshly signed client secret", () => {
    setConfiguredEnv();

    const config = resolveAppleOAuthProviderConfig({ deploymentMode: "authenticated" });
    expect(config).not.toBeNull();
    expect(config?.clientId).toBe("io.phantomagent.paperclip.web");
    expect(config?.appBundleIdentifier).toBeUndefined();
    expect(config?.clientSecret.split(".")).toHaveLength(3);
  });

  it("passes the app bundle identifier through for native idToken sign-in", () => {
    setConfiguredEnv();
    process.env.APPLE_APP_BUNDLE_IDENTIFIER = "io.phantomagent.paperclip";

    const config = resolveAppleOAuthProviderConfig({ deploymentMode: "authenticated" });
    expect(config?.appBundleIdentifier).toBe("io.phantomagent.paperclip");
  });

  it("accepts a base64-wrapped private key", () => {
    setConfiguredEnv();
    delete process.env.APPLE_PRIVATE_KEY;
    process.env.APPLE_PRIVATE_KEY_BASE64 = Buffer.from(privateKeyPem, "utf8").toString("base64");

    const config = resolveAppleOAuthProviderConfig({ deploymentMode: "authenticated" });
    expect(config?.clientSecret.split(".")).toHaveLength(3);
  });

  it("accepts a private key with escaped newlines", () => {
    setConfiguredEnv();
    process.env.APPLE_PRIVATE_KEY = privateKeyPem.replaceAll("\n", "\\n");

    const config = resolveAppleOAuthProviderConfig({ deploymentMode: "authenticated" });
    expect(config?.clientSecret.split(".")).toHaveLength(3);
  });

  it("honors explicit disable flag", () => {
    setConfiguredEnv();
    process.env.PAPERCLIP_APPLE_SSO_ENABLED = "false";

    expect(resolveAppleOAuthProviderConfig({
      deploymentMode: "authenticated",
    })).toBeNull();
  });

  it("fails loud when the configured private key is not a usable key", () => {
    setConfiguredEnv();
    process.env.APPLE_PRIVATE_KEY = "not-a-pem";

    expect(() => resolveAppleOAuthProviderConfig({
      deploymentMode: "authenticated",
    })).toThrow(/not a valid Sign in with Apple key/);
  });
});

describe("isAppleOAuthConfigured", () => {
  it("reflects resolved configuration", () => {
    setConfiguredEnv();
    expect(isAppleOAuthConfigured({ deploymentMode: "authenticated" })).toBe(true);
    expect(isAppleOAuthConfigured({ deploymentMode: "local_trusted" })).toBe(false);
  });
});
