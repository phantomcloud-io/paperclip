import { createHmac, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubAppJwt,
  createGitHubInstallationAccessToken,
  parseGitHubAppSecretMaterial,
  updateGitHubAppDefaultPermissions,
  verifyGitHubWebhookSignature,
} from "../services/github-app-auth.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

describe("verifyGitHubWebhookSignature", () => {
  it("accepts valid X-Hub-Signature-256 values", () => {
    const secret = "hook-secret";
    const rawBody = Buffer.from(JSON.stringify({ zen: "ping" }));
    const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

    expect(verifyGitHubWebhookSignature(secret, rawBody, signature)).toBe(true);
    expect(verifyGitHubWebhookSignature(secret, rawBody, "sha256=deadbeef")).toBe(false);
    expect(verifyGitHubWebhookSignature("", rawBody, signature)).toBe(false);
  });
});

describe("parseGitHubAppSecretMaterial", () => {
  it("accepts github_app material and rejects other shapes", () => {
    expect(
      parseGitHubAppSecretMaterial(
        JSON.stringify({
          type: "github_app",
          appId: "4242",
          clientId: "Iv1.x",
          clientSecret: "secret",
          webhookSecret: "hook",
          privateKey,
        }),
      ),
    ).toMatchObject({
      type: "github_app",
      appId: "4242",
      privateKey,
    });
    expect(parseGitHubAppSecretMaterial(JSON.stringify({ type: "other" }))).toBeNull();
    expect(parseGitHubAppSecretMaterial("not-json")).toBeNull();
  });
});

describe("verifyGitHubWebhookSignature", () => {
  it("accepts valid sha256 signatures", () => {
    const body = Buffer.from(JSON.stringify({ zen: "test" }));
    const secret = "hook-secret";
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(verifyGitHubWebhookSignature(secret, body, signature)).toBe(true);
  });

  it("rejects invalid signatures", () => {
    const body = Buffer.from("{}");
    expect(verifyGitHubWebhookSignature("hook-secret", body, "sha256=deadbeef")).toBe(false);
  });
});

describe("createGitHubAppJwt", () => {
  it("produces a three-part RS256 JWT", () => {
    const jwt = createGitHubAppJwt("4242", privateKey, 1_700_000_000);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(payload.iss).toBe("4242");
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });
});

describe("createGitHubInstallationAccessToken", () => {
  it("exchanges app JWT for an installation token and never returns PEM", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.github.com/app/installations/987654/access_tokens");
      expect(init?.method).toBe("POST");
      const auth = (init?.headers as Record<string, string>).Authorization;
      expect(auth).toMatch(/^Bearer eyJ/);
      return new Response(JSON.stringify({ token: "ghs_install_token_abc" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });

    const issued = await createGitHubInstallationAccessToken(
      { appId: "4242", privateKey },
      "987654",
      { fetchFn: fetchFn as unknown as typeof fetch },
    );

    expect(issued?.token).toBe("ghs_install_token_abc");
    expect(issued?.expiresAt).toBeInstanceOf(Date);
    expect(JSON.stringify(issued)).not.toMatch(/BEGIN RSA|privateKey/i);
  });

  it("parses expires_at and permissions from GitHub", async () => {
    const expiresAt = "2026-07-04T06:00:00.000Z";
    const issued = await createGitHubInstallationAccessToken(
      { appId: "4242", privateKey },
      "987654",
      {
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              token: "ghs_install_token_abc",
              expires_at: expiresAt,
              permissions: { contents: "read", metadata: "read" },
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          )) as unknown as typeof fetch,
      },
    );

    expect(issued?.token).toBe("ghs_install_token_abc");
    expect(issued?.expiresAt.toISOString()).toBe(expiresAt);
    expect(issued?.permissions).toEqual({ contents: "read", metadata: "read" });
  });

  it("requests explicit installation permissions when provided", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.github.com/app/installations/987654/access_tokens");
      expect(init?.method).toBe("POST");
      expect(init?.body).toBe(JSON.stringify({ permissions: { actions: "write" } }));
      return new Response(JSON.stringify({ token: "ghs_install_token_abc" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });

    const issued = await createGitHubInstallationAccessToken(
      { appId: "4242", privateKey },
      "987654",
      {
        fetchFn: fetchFn as unknown as typeof fetch,
        permissions: { actions: "write" },
      },
    );

    expect(issued?.token).toBe("ghs_install_token_abc");
  });

  it("returns null when GitHub rejects the exchange", async () => {
    const issued = await createGitHubInstallationAccessToken(
      { appId: "4242", privateKey },
      "987654",
      {
        fetchFn: (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch,
      },
    );
    expect(issued).toBeNull();
  });
});

describe("updateGitHubAppDefaultPermissions", () => {
  it("PATCHes /app with merged default_permissions", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.github.com/app");
      expect(init?.method).toBe("PATCH");
      expect(init?.body).toBe(
        JSON.stringify({
          default_permissions: {
            contents: "read",
            metadata: "read",
            actions: "write",
          },
        }),
      );
      return new Response(
        JSON.stringify({
          permissions: {
            contents: "read",
            metadata: "read",
            actions: "write",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const permissions = await updateGitHubAppDefaultPermissions(
      { appId: "4242", privateKey },
      { contents: "read", metadata: "read", actions: "write" },
      { fetchFn: fetchFn as unknown as typeof fetch },
    );

    expect(permissions).toEqual({
      contents: "read",
      metadata: "read",
      actions: "write",
    });
  });
});
