import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authAccounts, authUsers } from "@paperclipai/db";

export type PhantomCallerIdentityProvider = "entra" | "google" | "okta" | "oidc";

/** Matches Phantom A5 CallerIdentityClaims — see A5_IDENTITY_CONTEXT_RUNTIME_DISCOVERY_CONTRACT.md */
export type PhantomCallerIdentityClaims = {
  provider: PhantomCallerIdentityProvider;
  tenantId: string;
  externalUserId: string;
  email?: string;
  groupIds: string[];
  displayName?: string;
};

export const PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY = "paperclipPhantomCallerIdentity";

const CREDENTIAL_PROVIDER_IDS = new Set(["credential", "email", "password"]);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function mapProviderId(providerId: string): PhantomCallerIdentityProvider | null {
  const normalized = providerId.trim().toLowerCase();
  if (normalized === "google") return "google";
  if (normalized === "microsoft" || normalized === "azure" || normalized === "entra") return "entra";
  if (normalized === "okta") return "okta";
  if (CREDENTIAL_PROVIDER_IDS.has(normalized)) return null;
  return "oidc";
}

function deriveTenantId(
  provider: PhantomCallerIdentityProvider,
  email: string,
  googleHd: string | null | undefined,
): string {
  const hostedDomain = readNonEmptyString(googleHd);
  if (provider === "google" && hostedDomain) return hostedDomain;
  const at = email.indexOf("@");
  if (at >= 0) return email.slice(at + 1).trim().toLowerCase();
  return email.trim().toLowerCase();
}

function readConfiguredGroupIds(): string[] {
  const raw = process.env.PAPERCLIP_PHANTOM_IDENTITY_GROUP_IDS?.trim();
  if (!raw) return [];
  return [...new Set(raw.split(",").map((entry) => entry.trim()).filter(Boolean))];
}

function pickOauthAccount(
  accounts: Array<{ accountId: string; providerId: string }>,
): { accountId: string; providerId: string } | null {
  for (const account of accounts) {
    const provider = mapProviderId(account.providerId);
    if (!provider) continue;
    const externalUserId = readNonEmptyString(account.accountId);
    if (!externalUserId) continue;
    return { accountId: externalUserId, providerId: account.providerId };
  }
  return null;
}

export type ResolvePhantomCallerIdentityOptions = {
  googleHd?: string | null;
  groupIds?: string[];
};

/**
 * Resolve structured SSO claims for Phantom metadata.identity from a Paperclip board user.
 * Returns null when the user has no linked OAuth/SSO account or required fields are missing.
 */
export async function resolvePhantomCallerIdentity(
  db: Db,
  userId: string,
  options: ResolvePhantomCallerIdentityOptions = {},
): Promise<PhantomCallerIdentityClaims | null> {
  const normalizedUserId = readNonEmptyString(userId);
  if (!normalizedUserId) return null;

  const user = await db
    .select({
      id: authUsers.id,
      email: authUsers.email,
      name: authUsers.name,
    })
    .from(authUsers)
    .where(eq(authUsers.id, normalizedUserId))
    .then((rows) => rows[0] ?? null);
  if (!user) return null;

  const email = readNonEmptyString(user.email);
  if (!email) return null;

  const accounts = await db
    .select({
      accountId: authAccounts.accountId,
      providerId: authAccounts.providerId,
    })
    .from(authAccounts)
    .where(eq(authAccounts.userId, normalizedUserId));

  const oauthAccount = pickOauthAccount(accounts);
  if (!oauthAccount) return null;

  const provider = mapProviderId(oauthAccount.providerId);
  if (!provider) return null;

  const tenantId = deriveTenantId(provider, email, options.googleHd);
  const groupIds =
    options.groupIds && options.groupIds.length > 0
      ? [...new Set(options.groupIds.map((id) => id.trim()).filter(Boolean))]
      : readConfiguredGroupIds();

  const displayName = readNonEmptyString(user.name);

  return {
    provider,
    tenantId,
    externalUserId: oauthAccount.accountId,
    email,
    groupIds,
    ...(displayName ? { displayName } : {}),
  };
}

export function resolvePhantomIdentityInitiatingUserId(input: {
  wakeCommentAuthorUserId?: string | null;
  wakeupRequestedByActorType?: string | null;
  wakeupRequestedByActorId?: string | null;
}): string | null {
  const fromComment = readNonEmptyString(input.wakeCommentAuthorUserId);
  if (fromComment) return fromComment;
  if (input.wakeupRequestedByActorType === "user") {
    return readNonEmptyString(input.wakeupRequestedByActorId);
  }
  return null;
}
