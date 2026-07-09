import { pgTable, uuid, text, timestamp, jsonb, boolean, index } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

export const companyRuntimeProviders = pgTable(
  "company_runtime_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("disconnected"),
    secretId: uuid("secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("company_runtime_providers_company_idx").on(table.companyId),
    companyProviderIdx: index("company_runtime_providers_company_provider_idx").on(
      table.companyId,
      table.provider,
    ),
    companyDefaultIdx: index("company_runtime_providers_company_default_idx").on(
      table.companyId,
      table.isDefault,
    ),
  }),
);
