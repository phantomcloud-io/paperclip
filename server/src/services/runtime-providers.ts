import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyRuntimeProviders, companySecrets } from "@paperclipai/db";
import type {
  CompanyRuntimeProvider,
  ConnectRuntimeProviderInput,
  RuntimeProviderConfig,
  RuntimeProviderId,
  UpdateRuntimeProviderInput,
} from "@paperclipai/shared";
import {
  RUNTIME_PROVIDER_IDS,
  RUNTIME_PROVIDER_SECRET_KEYS,
  toRuntimeProviderCredentialRef,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { secretService } from "./secrets.js";

const OWNER_ADMIN_ROLES = new Set(["owner", "admin"]);

export type RuntimeProviderActor = {
  actorType: "user" | "agent" | "system";
  actorId: string;
  userId: string | null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
  isInstanceAdmin?: boolean;
};

function isOwnerOrAdmin(actor: RuntimeProviderActor): boolean {
  if (actor.isLocalImplicit || actor.isInstanceAdmin) return true;
  return actor.membershipRole != null && OWNER_ADMIN_ROLES.has(actor.membershipRole);
}

function assertCanManage(actor: RuntimeProviderActor) {
  if (!isOwnerOrAdmin(actor)) {
    throw forbidden("Only Owner/Admin can manage runtime providers");
  }
}

function asConfig(config: Record<string, unknown> | null | undefined): RuntimeProviderConfig {
  return (config ?? {}) as RuntimeProviderConfig;
}

function toPublic(row: typeof companyRuntimeProviders.$inferSelect): CompanyRuntimeProvider {
  return {
    id: row.id,
    companyId: row.companyId,
    provider: row.provider,
    status: row.status,
    secretId: row.secretId,
    config: asConfig(row.config as Record<string, unknown>),
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    credentialRef: toRuntimeProviderCredentialRef({
      id: row.id,
      provider: row.provider,
    }),
  };
}

function assertKnownProvider(provider: string): RuntimeProviderId {
  if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw unprocessable(`Unknown runtime provider: ${provider}`);
  }
  return provider as RuntimeProviderId;
}

export function runtimeProviderService(db: Db) {
  const secrets = secretService(db);

  async function clearDefault(companyId: string, exceptId?: string) {
    const rows = await db
      .select()
      .from(companyRuntimeProviders)
      .where(
        and(
          eq(companyRuntimeProviders.companyId, companyId),
          eq(companyRuntimeProviders.isDefault, true),
        ),
      );
    for (const row of rows) {
      if (exceptId && row.id === exceptId) continue;
      await db
        .update(companyRuntimeProviders)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(eq(companyRuntimeProviders.id, row.id));
    }
  }

  async function storeProviderSecret(
    companyId: string,
    provider: RuntimeProviderId,
    value: string,
    actor: RuntimeProviderActor,
    existingSecretId: string | null,
  ): Promise<string> {
    const key = RUNTIME_PROVIDER_SECRET_KEYS[provider];
    const name = `runtime-provider-${provider}`;
    const actorRef = { userId: actor.userId, agentId: null as string | null };

    if (existingSecretId) {
      await secrets.rotate(existingSecretId, { value }, actorRef);
      return existingSecretId;
    }

    const existingByKey = await db
      .select({ id: companySecrets.id })
      .from(companySecrets)
      .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.key, key)))
      .then((rows) => rows[0] ?? null);
    if (existingByKey) {
      await secrets.rotate(existingByKey.id, { value }, actorRef);
      return existingByKey.id;
    }

    const created = await secrets.create(
      companyId,
      {
        name,
        key,
        provider: "local_encrypted",
        value,
        description: `${provider} credentials for Agent Runtime Provider (Phantom BYOK)`,
        managedMode: "paperclip_managed",
      },
      actorRef,
    );
    return created.id;
  }

  return {
    list: async (companyId: string, actor: RuntimeProviderActor): Promise<CompanyRuntimeProvider[]> => {
      void actor;
      const rows = await db
        .select()
        .from(companyRuntimeProviders)
        .where(eq(companyRuntimeProviders.companyId, companyId))
        .orderBy(desc(companyRuntimeProviders.isDefault), desc(companyRuntimeProviders.updatedAt));
      return rows.map(toPublic);
    },

    connect: async (
      companyId: string,
      input: ConnectRuntimeProviderInput,
      actor: RuntimeProviderActor,
    ): Promise<CompanyRuntimeProvider> => {
      assertCanManage(actor);
      const provider = assertKnownProvider(input.provider);
      if (!input.apiKey?.trim()) {
        throw unprocessable("apiKey is required for this provider");
      }

      const existing = await db
        .select()
        .from(companyRuntimeProviders)
        .where(
          and(
            eq(companyRuntimeProviders.companyId, companyId),
            eq(companyRuntimeProviders.provider, provider),
          ),
        )
        .then((rows) => rows[0] ?? null);

      const config: RuntimeProviderConfig = {
        ...(input.agentRuntimeSlug ? { agentRuntimeSlug: input.agentRuntimeSlug } : {}),
      };

      let row = existing;
      if (!row) {
        [row] = await db
          .insert(companyRuntimeProviders)
          .values({
            companyId,
            provider,
            status: "connected",
            config: config as Record<string, unknown>,
            isDefault: input.isDefault ?? false,
          })
          .returning();
      } else {
        [row] = await db
          .update(companyRuntimeProviders)
          .set({
            status: "connected",
            config: { ...asConfig(row.config as Record<string, unknown>), ...config } as Record<
              string,
              unknown
            >,
            updatedAt: new Date(),
          })
          .where(eq(companyRuntimeProviders.id, row.id))
          .returning();
      }

      const secretId = await storeProviderSecret(
        companyId,
        provider,
        input.apiKey.trim(),
        actor,
        row!.secretId,
      );

      [row] = await db
        .update(companyRuntimeProviders)
        .set({ secretId, updatedAt: new Date() })
        .where(eq(companyRuntimeProviders.id, row!.id))
        .returning();

      const makeDefault = input.isDefault ?? !existing;
      if (makeDefault) {
        await clearDefault(companyId, row!.id);
        [row] = await db
          .update(companyRuntimeProviders)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(companyRuntimeProviders.id, row!.id))
          .returning();
      }

      return toPublic(row!);
    },

    update: async (
      id: string,
      input: UpdateRuntimeProviderInput,
      actor: RuntimeProviderActor,
    ): Promise<CompanyRuntimeProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyRuntimeProviders)
        .where(eq(companyRuntimeProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Runtime provider not found");

      const provider = assertKnownProvider(row.provider);
      const config = { ...asConfig(row.config as Record<string, unknown>) };
      if (input.agentRuntimeSlug !== undefined) {
        if (input.agentRuntimeSlug === null) delete config.agentRuntimeSlug;
        else config.agentRuntimeSlug = input.agentRuntimeSlug;
      }

      let secretId = row.secretId;
      if (input.apiKey) {
        secretId = await storeProviderSecret(
          row.companyId,
          provider,
          input.apiKey,
          actor,
          row.secretId,
        );
      }

      const [updated] = await db
        .update(companyRuntimeProviders)
        .set({
          // Saving a new key reconnects the provider; an explicit status still wins.
          ...(input.status
            ? { status: input.status }
            : input.apiKey
              ? { status: "connected" as const }
              : {}),
          config: config as Record<string, unknown>,
          secretId,
          updatedAt: new Date(),
        })
        .where(eq(companyRuntimeProviders.id, id))
        .returning();

      return toPublic(updated!);
    },

    setDefault: async (id: string, actor: RuntimeProviderActor): Promise<CompanyRuntimeProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyRuntimeProviders)
        .where(eq(companyRuntimeProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Runtime provider not found");
      if (row.status !== "connected" || !row.secretId) {
        throw unprocessable("Only connected runtime providers can be set as default");
      }
      await clearDefault(row.companyId, row.id);
      const [updated] = await db
        .update(companyRuntimeProviders)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(companyRuntimeProviders.id, id))
        .returning();
      return toPublic(updated!);
    },

    disconnect: async (id: string, actor: RuntimeProviderActor): Promise<CompanyRuntimeProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyRuntimeProviders)
        .where(eq(companyRuntimeProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Runtime provider not found");

      const [updated] = await db
        .update(companyRuntimeProviders)
        .set({
          status: "disconnected",
          isDefault: false,
          updatedAt: new Date(),
        })
        .where(eq(companyRuntimeProviders.id, id))
        .returning();

      return toPublic(updated!);
    },
  };
}
