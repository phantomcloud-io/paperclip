import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/**
 * ProviderConnection — the durable, revocable record of an external provider
 * credential (the Auth Plane's `ApplicationCredentialConnection`). NOT an
 * `ApplicationClient` (the Proxy -> Phantom front-door), which is never
 * conflated with this.
 *
 * The durable discriminator is `authenticationMethod` and it has exactly two
 * values: `api_key | oauth`. Ceremony mechanics (`code_entry | device_poll`)
 * describe how a sign-in *attempt* finishes and live on the session, never on
 * the connection.
 *
 * Scope axis is `ouId` only (Auth Plane vocabulary): null = company default,
 * set = project override that the control plane resolved into OU scope. There
 * is deliberately no `projectId` column. This pass writes company-default
 * connections only (`ouId` null); project override lands with the proven
 * projectId -> OU mapping.
 *
 * The credential bytes never live on this row: `secretId`/`credentialRef` are
 * non-secret pointers into the encrypted custody plane (companySecrets).
 */
export const providerConnections = pgTable(
  "provider_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    // null = company default; set = project override (resolved OU scope).
    ouId: text("ou_id"),
    // The user who performed the sign-in (server-derived, never client-supplied).
    // text (not a uuid FK): board user ids are opaque strings (e.g. "local-board").
    ownerUserId: text("owner_user_id").notNull(),
    // anthropic | openai
    provider: text("provider").notNull(),
    // api_key | oauth — the only two durable credential categories.
    authenticationMethod: text("authentication_method").notNull(),
    // pending | active | revoking | revoked | reauth_required | failed
    status: text("status").notNull().default("pending"),
    // Non-secret pointer to the encrypted artifact; `kind` from CREDENTIAL_REF_KINDS
    // (oauth_connection | llm_api_key). Never carries credential bytes.
    credentialRef: jsonb("credential_ref").$type<{ kind: string; secretId?: string } | null>(),
    secretId: uuid("secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    // Append-only reauth/rotation lineage; ordinary status changes mutate in place.
    supersedesId: uuid("supersedes_id"),
    providerAccountId: text("provider_account_id"),
    providerMetadata: jsonb("provider_metadata").$type<Record<string, unknown>>(),
    // Set on truthful disconnect: how far revocation reached (e.g. provider_ttl_only).
    revocationClass: text("revocation_class"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("provider_connections_company_idx").on(table.companyId),
    companyProviderIdx: index("provider_connections_company_provider_idx").on(
      table.companyId,
      table.provider,
    ),
    companyOwnerIdx: index("provider_connections_company_owner_idx").on(
      table.companyId,
      table.ownerUserId,
    ),
    // Enforces 409 PROVIDER_ALREADY_CONNECTED at the DB for the live lifecycle:
    // one live connection per (company, provider, scope). coalesce(ou_id,'')
    // makes company-default (null) rows collide; revoked/failed/superseded rows
    // are excluded so lineage and reconnect stay possible.
    activeScopeUq: uniqueIndex("provider_connections_active_scope_uq")
      .on(table.companyId, table.provider, sql`coalesce(${table.ouId}, '')`)
      .where(sql`${table.status} in ('pending','active','revoking','reauth_required')`),
  }),
);
