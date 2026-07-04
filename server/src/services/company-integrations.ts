import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentIntegrationGrants,
  agents,
  companyIntegrations,
  companySecrets,
} from "@paperclipai/db";
import type {
  AgentIntegrationGrant,
  CompanyIntegration,
  CreateCompanyIntegration,
  SetAgentIntegrationGrants,
  UpdateCompanyIntegration,
} from "@paperclipai/shared";
import { toCredentialRef } from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";

const OWNER_ADMIN_ROLES = new Set(["owner", "admin"]);

export type CompanyIntegrationActor = {
  actorType: "user" | "agent" | "system";
  actorId: string;
  userId: string | null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
  isInstanceAdmin?: boolean;
};

function isOwnerOrAdmin(actor: CompanyIntegrationActor): boolean {
  if (actor.isLocalImplicit || actor.isInstanceAdmin) return true;
  return actor.membershipRole != null && OWNER_ADMIN_ROLES.has(actor.membershipRole);
}

function assertCanManage(actor: CompanyIntegrationActor) {
  if (!isOwnerOrAdmin(actor)) {
    throw forbidden("Only Owner/Admin can manage company integrations");
  }
}

function toPublicIntegration(
  row: typeof companyIntegrations.$inferSelect,
): CompanyIntegration {
  return {
    id: row.id,
    companyId: row.companyId,
    provider: row.provider,
    status: row.status,
    externalRef: row.externalRef,
    secretId: row.secretId,
    config: (row.config ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    credentialRef: toCredentialRef({
      id: row.id,
      provider: row.provider,
      externalRef: row.externalRef,
    }),
  };
}

function toPublicGrant(
  row: typeof agentIntegrationGrants.$inferSelect,
): AgentIntegrationGrant {
  return {
    id: row.id,
    agentId: row.agentId,
    companyIntegrationId: row.companyIntegrationId,
    allowed: row.allowed,
    createdAt: row.createdAt,
  };
}

export function companyIntegrationService(db: Db) {
  async function getIntegrationOrThrow(companyId: string, integrationId: string) {
    const row = await db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.id, integrationId),
          eq(companyIntegrations.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Integration not found");
    return row;
  }

  async function assertSecretInCompany(companyId: string, secretId: string) {
    const secret = await db
      .select({
        id: companySecrets.id,
        status: companySecrets.status,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.id, secretId),
          eq(companySecrets.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!secret || secret.status === "deleted") {
      throw unprocessable("secretId must reference an active company secret in this company");
    }
  }

  async function assertAgentsInCompany(companyId: string, agentIds: string[]) {
    const uniqueIds = [...new Set(agentIds)];
    if (uniqueIds.length === 0) return;
    const rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    const known = new Set(rows.map((row) => row.id));
    const missing = uniqueIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw unprocessable("All agents must belong to this company");
    }
  }

  return {
    list: async (companyId: string): Promise<CompanyIntegration[]> => {
      const rows = await db
        .select()
        .from(companyIntegrations)
        .where(eq(companyIntegrations.companyId, companyId))
        .orderBy(asc(companyIntegrations.provider), asc(companyIntegrations.createdAt));
      return rows.map(toPublicIntegration);
    },

    get: async (companyId: string, integrationId: string): Promise<CompanyIntegration> => {
      const row = await getIntegrationOrThrow(companyId, integrationId);
      return toPublicIntegration(row);
    },

    create: async (
      companyId: string,
      input: CreateCompanyIntegration,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      if (input.secretId) {
        await assertSecretInCompany(companyId, input.secretId);
      }

      const [row] = await db
        .insert(companyIntegrations)
        .values({
          companyId,
          provider: input.provider,
          status: input.status ?? "connected",
          externalRef: input.externalRef ?? null,
          secretId: input.secretId ?? null,
          config: input.config ?? {},
        })
        .returning();

      return toPublicIntegration(row);
    },

    update: async (
      companyId: string,
      integrationId: string,
      input: UpdateCompanyIntegration,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);

      if (input.secretId) {
        await assertSecretInCompany(companyId, input.secretId);
      }

      const patch: Partial<typeof companyIntegrations.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (input.status !== undefined) patch.status = input.status;
      if (input.externalRef !== undefined) patch.externalRef = input.externalRef;
      if (input.secretId !== undefined) patch.secretId = input.secretId;
      if (input.config !== undefined) patch.config = input.config;

      const [row] = await db
        .update(companyIntegrations)
        .set(patch)
        .where(
          and(
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();
      if (!row) throw notFound("Integration not found");
      return toPublicIntegration(row);
    },

    disconnect: async (
      companyId: string,
      integrationId: string,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);

      const [row] = await db
        .update(companyIntegrations)
        .set({
          status: "disconnected",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();
      if (!row) throw notFound("Integration not found");
      return toPublicIntegration(row);
    },

    listGrants: async (
      companyId: string,
      integrationId: string,
    ): Promise<AgentIntegrationGrant[]> => {
      await getIntegrationOrThrow(companyId, integrationId);
      const rows = await db
        .select()
        .from(agentIntegrationGrants)
        .where(eq(agentIntegrationGrants.companyIntegrationId, integrationId))
        .orderBy(asc(agentIntegrationGrants.createdAt));
      return rows.map(toPublicGrant);
    },

    setGrants: async (
      companyId: string,
      integrationId: string,
      input: SetAgentIntegrationGrants,
      actor: CompanyIntegrationActor,
    ): Promise<AgentIntegrationGrant[]> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);
      await assertAgentsInCompany(
        companyId,
        input.grants.map((grant) => grant.agentId),
      );

      for (const grant of input.grants) {
        const existing = await db
          .select()
          .from(agentIntegrationGrants)
          .where(
            and(
              eq(agentIntegrationGrants.agentId, grant.agentId),
              eq(agentIntegrationGrants.companyIntegrationId, integrationId),
            ),
          )
          .then((rows) => rows[0] ?? null);

        if (existing) {
          await db
            .update(agentIntegrationGrants)
            .set({ allowed: grant.allowed })
            .where(eq(agentIntegrationGrants.id, existing.id))
            .returning();
        } else {
          await db.insert(agentIntegrationGrants).values({
            agentId: grant.agentId,
            companyIntegrationId: integrationId,
            allowed: grant.allowed,
          }).returning();
        }
      }

      const rows = await db
        .select()
        .from(agentIntegrationGrants)
        .where(eq(agentIntegrationGrants.companyIntegrationId, integrationId))
        .orderBy(asc(agentIntegrationGrants.createdAt));
      return rows.map(toPublicGrant);
    },

    /**
     * Observe-mode credential refs for an agent: connected integrations with an
     * allowed grant. Never includes secret material.
     */
    listCredentialRefsForAgent: async (
      companyId: string,
      agentId: string,
    ): Promise<CompanyIntegration["credentialRef"][]> => {
      const agent = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) throw notFound("Agent not found");

      const grants = await db
        .select()
        .from(agentIntegrationGrants)
        .where(
          and(
            eq(agentIntegrationGrants.agentId, agentId),
            eq(agentIntegrationGrants.allowed, true),
          ),
        );
      if (grants.length === 0) return [];

      const integrations = await db
        .select()
        .from(companyIntegrations)
        .where(
          and(
            eq(companyIntegrations.companyId, companyId),
            eq(companyIntegrations.status, "connected"),
          ),
        );
      const allowedIds = new Set(grants.map((grant) => grant.companyIntegrationId));

      return integrations
        .filter((integration) => allowedIds.has(integration.id))
        .map((integration) =>
          toCredentialRef({
            id: integration.id,
            provider: integration.provider,
            externalRef: integration.externalRef,
          }),
        );
    },
  };
}
