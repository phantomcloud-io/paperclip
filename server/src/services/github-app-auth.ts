import { createPrivateKey, createSign } from "node:crypto";
import { gitHubApiBase } from "./github-fetch.js";

export type GitHubAppSecretMaterial = {
  type: "github_app";
  appId: string;
  clientId: string | null;
  clientSecret: string | null;
  webhookSecret: string | null;
  privateKey: string;
};

function base64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input) : input;
  return buf.toString("base64url");
}

export function parseGitHubAppSecretMaterial(raw: string): GitHubAppSecretMaterial | null {
  try {
    const parsed = JSON.parse(raw) as Partial<GitHubAppSecretMaterial>;
    if (parsed?.type !== "github_app") return null;
    const appId = typeof parsed.appId === "string" ? parsed.appId.trim() : "";
    // Preserve PEM newlines; only reject blank material.
    const privateKey = typeof parsed.privateKey === "string" ? parsed.privateKey : "";
    if (!appId || !privateKey.trim()) return null;
    return {
      type: "github_app",
      appId,
      clientId: typeof parsed.clientId === "string" ? parsed.clientId : null,
      clientSecret: typeof parsed.clientSecret === "string" ? parsed.clientSecret : null,
      webhookSecret: typeof parsed.webhookSecret === "string" ? parsed.webhookSecret : null,
      privateKey,
    };
  } catch {
    return null;
  }
}

/**
 * Create a short-lived GitHub App JWT (RS256) for installation token exchange.
 */
export function createGitHubAppJwt(appId: string, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: appId,
    }),
  );
  const data = `${header}.${payload}`;
  const key = createPrivateKey(privateKeyPem);
  const signer = createSign("RSA-SHA256");
  signer.update(data);
  signer.end();
  const signature = signer.sign(key).toString("base64url");
  return `${data}.${signature}`;
}

export type CreateInstallationAccessTokenOptions = {
  githubHost?: string;
  fetchFn?: typeof fetch;
};

/** Short-lived GitHub App installation token. Never persist into run metadata. */
export type GitHubInstallationAccessToken = {
  token: string;
  expiresAt: Date;
  permissions: Record<string, string>;
};

const DEFAULT_INSTALL_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * Exchange App JWT + installation id for a short-lived installation access token.
 * Returns token + expiry metadata — callers must not persist the token into run metadata.
 */
export async function createGitHubInstallationAccessToken(
  material: Pick<GitHubAppSecretMaterial, "appId" | "privateKey">,
  installationId: string,
  options: CreateInstallationAccessTokenOptions = {},
): Promise<GitHubInstallationAccessToken | null> {
  const installation = installationId.trim();
  if (!installation) return null;

  const githubHost = options.githubHost?.trim() || "github.com";
  const fetchFn = options.fetchFn ?? fetch;
  const jwt = createGitHubAppJwt(material.appId, material.privateKey);
  const url = `${gitHubApiBase(githubHost)}/app/installations/${encodeURIComponent(installation)}/access_tokens`;

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
  });

  if (!response.ok) return null;

  try {
    const body = (await response.json()) as {
      token?: unknown;
      expires_at?: unknown;
      permissions?: unknown;
    };
    const token = typeof body.token === "string" && body.token.trim().length > 0 ? body.token.trim() : null;
    if (!token) return null;

    let expiresAt = new Date(Date.now() + DEFAULT_INSTALL_TOKEN_TTL_MS);
    if (typeof body.expires_at === "string" && body.expires_at.trim().length > 0) {
      const parsed = new Date(body.expires_at);
      if (!Number.isNaN(parsed.getTime())) expiresAt = parsed;
    }

    const permissions: Record<string, string> = {};
    if (body.permissions && typeof body.permissions === "object" && !Array.isArray(body.permissions)) {
      for (const [key, value] of Object.entries(body.permissions as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim().length > 0) {
          permissions[key] = value.trim();
        }
      }
    }

    return { token, expiresAt, permissions };
  } catch {
    return null;
  }
}
