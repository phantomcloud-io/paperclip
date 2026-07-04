import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  boolean,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { agents } from "./agents.js";
import { companySecrets } from "./company_secrets.js";

export const companyIntegrations = pgTable(
  "company_integrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("disconnected"),
    externalRef: text("external_ref"),
    secretId: uuid("secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("company_integrations_company_idx").on(table.companyId),
    companyProviderIdx: index("company_integrations_company_provider_idx").on(
      table.companyId,
      table.provider,
    ),
    companyStatusIdx: index("company_integrations_company_status_idx").on(
      table.companyId,
      table.status,
    ),
    secretIdx: index("company_integrations_secret_idx").on(table.secretId),
  }),
);

export const agentIntegrationGrants = pgTable(
  "agent_integration_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    companyIntegrationId: uuid("company_integration_id")
      .notNull()
      .references(() => companyIntegrations.id, { onDelete: "cascade" }),
    allowed: boolean("allowed").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    agentIntegrationUq: uniqueIndex("agent_integration_grants_agent_integration_uq").on(
      table.agentId,
      table.companyIntegrationId,
    ),
    integrationIdx: index("agent_integration_grants_integration_idx").on(table.companyIntegrationId),
    agentIdx: index("agent_integration_grants_agent_idx").on(table.agentId),
  }),
);
