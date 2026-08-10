import { createHmac, createPrivateKey, createSign, timingSafeEqual } from "node:crypto";
import { gitHubApiBase } from "./github-fetch.js";

export type GitHubAppSecretMaterial = {
  type: "github_app";
  appId: string;
  clientId: string | null;
  clientSecret: string | null;
  webhookSecret: string | null;
  privateKey: string;
};

export type GitHubPatSecretMaterial = {
  type: "github_pat";
  token: string;
};

export const GITHUB_PAT_EXTERNAL_REF = "local-pat";

function base64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input) : input;
  return buf.toString("base64url");
}

export function verifyGitHubWebhookSignature(
  webhookSecret: string,
  rawBody: Buffer,
  hubSignatureHeader: string,
): boolean {
  const secret = webhookSecret.trim();
  const provided = hubSignatureHeader.trim();
  if (!secret || !provided) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const normalized = provided.replace(/^sha256=/i, "");
  const providedBuf = Buffer.from(normalized);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function parseGitHubPatSecretMaterial(raw: string): GitHubPatSecretMaterial | null {
  try {
    const parsed = JSON.parse(raw) as Partial<GitHubPatSecretMaterial>;
    if (parsed?.type !== "github_pat") return null;
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (!token) return null;
    return { type: "github_pat", token };
  } catch {
    return null;
  }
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
  /** Subset of installation permissions to request on the minted token. */
  permissions?: Record<string, string>;
  /** Repository names (within the installation's account) to narrow the
   * token to. GitHub rejects names outside the installation's selection. */
  repositories?: string[];
};

export type GitHubAppDefaultPermissions = Record<string, string>;

export type UpdateGitHubAppDefaultPermissionsOptions = {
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
export type GitHubAppWebhookConfig = {
  url: string;
  contentType: string | null;
};

export type UpdateGitHubAppWebhookConfigOptions = {
  githubHost?: string;
  fetchFn?: typeof fetch;
  /** When set, included in PATCH body so GitHub keeps verifying signatures. */
  webhookSecret?: string | null;
};

/**
 * Read the GitHub App webhook configuration (JWT auth).
 */
export async function getGitHubAppWebhookConfig(
  material: Pick<GitHubAppSecretMaterial, "appId" | "privateKey">,
  options: Pick<UpdateGitHubAppWebhookConfigOptions, "githubHost" | "fetchFn"> = {},
): Promise<GitHubAppWebhookConfig | null> {
  const githubHost = options.githubHost?.trim() || "github.com";
  const fetchFn = options.fetchFn ?? fetch;
  const jwt = createGitHubAppJwt(material.appId, material.privateKey);
  const url = `${gitHubApiBase(githubHost)}/app/hook/config`;

  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
  });

  if (!response.ok) return null;

  try {
    const body = (await response.json()) as { url?: unknown; content_type?: unknown };
    const hookUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!hookUrl) return null;
    const contentType =
      typeof body.content_type === "string" && body.content_type.trim().length > 0
        ? body.content_type.trim()
        : null;
    return { url: hookUrl, contentType };
  } catch {
    return null;
  }
}

/**
 * Update the GitHub App webhook URL (JWT auth). Returns false when GitHub rejects the update.
 */
export async function updateGitHubAppWebhookConfig(
  material: Pick<GitHubAppSecretMaterial, "appId" | "privateKey">,
  webhookUrl: string,
  options: UpdateGitHubAppWebhookConfigOptions = {},
): Promise<boolean> {
  const targetUrl = webhookUrl.trim();
  if (!targetUrl) return false;

  const githubHost = options.githubHost?.trim() || "github.com";
  const fetchFn = options.fetchFn ?? fetch;
  const jwt = createGitHubAppJwt(material.appId, material.privateKey);
  const url = `${gitHubApiBase(githubHost)}/app/hook/config`;

  const payload: Record<string, string> = {
    url: targetUrl,
    content_type: "json",
    insecure_ssl: "0",
  };
  if (typeof options.webhookSecret === "string" && options.webhookSecret.trim().length > 0) {
    payload.secret = options.webhookSecret.trim();
  }

  const response = await fetchFn(url, {
    method: "PATCH",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
    body: JSON.stringify(payload),
  });

  return response.ok;
}

/**
 * Read the GitHub App default_permissions (JWT auth).
 */
export async function getGitHubAppDefaultPermissions(
  material: Pick<GitHubAppSecretMaterial, "appId" | "privateKey">,
  options: UpdateGitHubAppDefaultPermissionsOptions = {},
): Promise<GitHubAppDefaultPermissions | null> {
  const githubHost = options.githubHost?.trim() || "github.com";
  const fetchFn = options.fetchFn ?? fetch;
  const jwt = createGitHubAppJwt(material.appId, material.privateKey);
  const url = `${gitHubApiBase(githubHost)}/app`;

  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
  });

  if (!response.ok) return null;

  try {
    const body = (await response.json()) as { permissions?: unknown };
    const permissions: GitHubAppDefaultPermissions = {};
    if (body.permissions && typeof body.permissions === "object" && !Array.isArray(body.permissions)) {
      for (const [key, value] of Object.entries(body.permissions as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim().length > 0) {
          permissions[key] = value.trim();
        }
      }
    }
    return permissions;
  } catch {
    return null;
  }
}

/**
 * Merge and PATCH GitHub App default_permissions (JWT auth).
 * Existing installations may require org approval before new scopes take effect.
 */
export async function updateGitHubAppDefaultPermissions(
  material: Pick<GitHubAppSecretMaterial, "appId" | "privateKey">,
  defaultPermissions: GitHubAppDefaultPermissions,
  options: UpdateGitHubAppDefaultPermissionsOptions = {},
): Promise<GitHubAppDefaultPermissions | null> {
  const githubHost = options.githubHost?.trim() || "github.com";
  const fetchFn = options.fetchFn ?? fetch;
  const jwt = createGitHubAppJwt(material.appId, material.privateKey);
  const url = `${gitHubApiBase(githubHost)}/app`;

  const response = await fetchFn(url, {
    method: "PATCH",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
    body: JSON.stringify({ default_permissions: defaultPermissions }),
  });

  if (!response.ok) return null;

  try {
    const body = (await response.json()) as { permissions?: unknown };
    const permissions: GitHubAppDefaultPermissions = {};
    if (body.permissions && typeof body.permissions === "object" && !Array.isArray(body.permissions)) {
      for (const [key, value] of Object.entries(body.permissions as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim().length > 0) {
          permissions[key] = value.trim();
        }
      }
    }
    return permissions;
  } catch {
    return null;
  }
}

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

  const init: RequestInit = {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paperclip-github-app-auth",
    },
  };
  const bodyFields: Record<string, unknown> = {};
  if (options.permissions && Object.keys(options.permissions).length > 0) {
    bodyFields.permissions = options.permissions;
  }
  if (options.repositories && options.repositories.length > 0) {
    bodyFields.repositories = options.repositories;
  }
  if (Object.keys(bodyFields).length > 0) {
    init.headers = {
      ...init.headers,
      "Content-Type": "application/json",
    };
    init.body = JSON.stringify(bodyFields);
  }

  const response = await fetchFn(url, init);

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
