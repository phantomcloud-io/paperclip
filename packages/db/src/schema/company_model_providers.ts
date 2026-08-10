import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";
import { providerConnections } from "./provider_connections.js";

export const companyModelProviders = pgTable(
  "company_model_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("disconnected"),
    secretId: uuid("secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    // Explicit link back to the ProviderConnection lifecycle AUTHORITY. This row
    // is the runtime-facing PROJECTION of that connection: they share the SAME
    // opaque secretId (never a duplicated credential). Null for legacy paste-a-key
    // (api_key) model-provider rows that were created without a connection.
    providerConnectionId: uuid("provider_connection_id").references(() => providerConnections.id, {
      onDelete: "set null",
    }),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("company_model_providers_company_idx").on(table.companyId),
    companyProviderIdx: index("company_model_providers_company_provider_idx").on(
      table.companyId,
      table.provider,
    ),
    companyDefaultIdx: index("company_model_providers_company_default_idx").on(
      table.companyId,
      table.isDefault,
    ),
    // One projection per authority connection: makes the projection<->authority
    // link explicit and the attachCredential idempotency key unambiguous. Partial
    // (non-null only) so legacy api_key rows with a null link never collide.
    providerConnectionUq: uniqueIndex("company_model_providers_provider_connection_uq")
      .on(table.providerConnectionId)
      .where(sql`${table.providerConnectionId} is not null`),
  }),
);
