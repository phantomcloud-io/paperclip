import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, companyModelProviders, companySecrets } from "@paperclipai/db";
import type {
  BedrockModelProviderSecret,
  CompanyModelProvider,
  ConnectModelProviderInput,
  ModelProviderConfig,
  ModelProviderId,
  UpdateModelProviderInput,
} from "@paperclipai/shared";
import {
  DEFAULT_API_BASE_BY_PROVIDER,
  DEFAULT_MODEL_BY_PROVIDER,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDER_SECRET_KEYS,
  modelProviderSupportsChatStream,
  normalizeModelForProvider,
  toModelProviderCredentialRef,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { secretService } from "./secrets.js";
import { syncPhantomModelProviderPolicyForCompany } from "./phantom-model-provider-policy-sync.js";

const OWNER_ADMIN_ROLES = new Set(["owner", "admin"]);

/** Stable contract — do not reorder without an explicit product lock. */
export type ModelResolutionSource =
  | "explicit"
  | "agent"
  | "connected_provider"
  | "company_preferred"
  | "system_default";

export type CompanyDefaultModel = {
  provider: ModelProviderId;
  model: string;
  resolvedBy: ModelResolutionSource;
};

export type ResolveCompanyDefaultModelOpts = {
  /** 1. Explicit request (provider + model both required). */
  explicit?: { provider: ModelProviderId; model: string } | null;
  /** 2. Agent adapterConfig.model override (model id only). */
  agentModel?: string | null;
};

const SYSTEM_DEFAULT_PROVIDER: ModelProviderId = "openai";
const SYSTEM_DEFAULT_MODEL = DEFAULT_MODEL_BY_PROVIDER.openai;

export type ModelProviderActor = {
  actorType: "user" | "agent" | "system";
  actorId: string;
  userId: string | null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
  isInstanceAdmin?: boolean;
};

export type ResolvedModelProvider = {
  /** Present when Connect Provider credentials are available for direct/BYOK. */
  row?: typeof companyModelProviders.$inferSelect;
  provider: ModelProviderId;
  model: string;
  apiKey?: string;
  apiBaseUrl?: string;
  bedrock?: BedrockModelProviderSecret & { region: string };
};

/** True when the resolution includes credentials for direct (non-Phantom) streaming. */
export function hasDirectModelCredentials(
  resolved: ResolvedModelProvider | null | undefined,
): resolved is ResolvedModelProvider & (
  | { apiKey: string }
  | { bedrock: BedrockModelProviderSecret & { region: string } }
) {
  return Boolean(resolved?.apiKey || resolved?.bedrock);
}

function isOwnerOrAdmin(actor: ModelProviderActor): boolean {
  if (actor.isLocalImplicit || actor.isInstanceAdmin) return true;
  return actor.membershipRole != null && OWNER_ADMIN_ROLES.has(actor.membershipRole);
}

function assertCanManage(actor: ModelProviderActor) {
  if (!isOwnerOrAdmin(actor)) {
    throw forbidden("Only Owner/Admin can manage model providers");
  }
}

function asConfig(config: Record<string, unknown> | null | undefined): ModelProviderConfig {
  return (config ?? {}) as ModelProviderConfig;
}

function toPublic(row: typeof companyModelProviders.$inferSelect): CompanyModelProvider {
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
    credentialRef: toModelProviderCredentialRef({
      id: row.id,
      provider: row.provider,
    }),
  };
}

function assertKnownProvider(provider: string): ModelProviderId {
  if (!(MODEL_PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw unprocessable(`Unknown model provider: ${provider}`);
  }
  return provider as ModelProviderId;
}

function parseBedrockSecret(raw: string): BedrockModelProviderSecret | null {
  try {
    const parsed = JSON.parse(raw) as BedrockModelProviderSecret;
    if (
      typeof parsed.accessKeyId === "string" &&
      parsed.accessKeyId.trim() &&
      typeof parsed.secretAccessKey === "string" &&
      parsed.secretAccessKey.trim()
    ) {
      return {
        accessKeyId: parsed.accessKeyId.trim(),
        secretAccessKey: parsed.secretAccessKey.trim(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function modelProviderService(db: Db) {
  const secrets = secretService(db);

  async function clearDefault(companyId: string, exceptId?: string) {
    const rows = await db
      .select()
      .from(companyModelProviders)
      .where(and(eq(companyModelProviders.companyId, companyId), eq(companyModelProviders.isDefault, true)));
    for (const row of rows) {
      if (exceptId && row.id === exceptId) continue;
      await db
        .update(companyModelProviders)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(eq(companyModelProviders.id, row.id));
    }
  }

  async function storeProviderSecret(
    companyId: string,
    provider: ModelProviderId,
    value: string,
    actor: ModelProviderActor,
    existingSecretId: string | null,
  ): Promise<string> {
    const key = MODEL_PROVIDER_SECRET_KEYS[provider];
    const name = `model-provider-${provider}`;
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
        description: `${provider} credentials for Model Provider (Conference Room fast lane)`,
        managedMode: "paperclip_managed",
      },
      actorRef,
    );
    return created.id;
  }

  /**
   * Model selection without requiring a Connect Provider key.
   *
   * Precedence (stable contract):
   * 1. Explicit request
   * 2. Agent override (adapterConfig.model)
   * 3. Connected provider default
   * 4. Company preferred default
   * 5. System default (openai / gpt-4o)
   */
  async function resolveCompanyDefaultModel(
    companyId: string,
    opts: ResolveCompanyDefaultModelOpts = {},
  ): Promise<CompanyDefaultModel> {
    if (opts.explicit?.provider && opts.explicit.model.trim()) {
      const provider = assertKnownProvider(opts.explicit.provider);
      return {
        provider,
        model: normalizeModelForProvider(provider, opts.explicit.model.trim()),
        resolvedBy: "explicit",
      };
    }

    const agentModel =
      typeof opts.agentModel === "string" && opts.agentModel.trim()
        ? opts.agentModel.trim()
        : null;

    const connected = and(
      eq(companyModelProviders.companyId, companyId),
      eq(companyModelProviders.status, "connected"),
    );
    const connectedRows = await db
      .select()
      .from(companyModelProviders)
      .where(connected)
      .orderBy(desc(companyModelProviders.isDefault), desc(companyModelProviders.updatedAt));

    const defaultRow = connectedRows.find((row) => row.isDefault) ?? null;
    const connectedRow =
      (defaultRow && modelProviderSupportsChatStream(defaultRow.provider) ? defaultRow : null) ??
      connectedRows.find((candidate) => modelProviderSupportsChatStream(candidate.provider)) ??
      null;

    if (agentModel) {
      // Agent overrides model; provider from connected default when present, else company preferred.
      let provider: ModelProviderId = SYSTEM_DEFAULT_PROVIDER;
      if (connectedRow?.secretId) {
        provider = assertKnownProvider(connectedRow.provider);
      } else {
        const [company] = await db
          .select({
            preferredDefaultProvider: companies.preferredDefaultProvider,
          })
          .from(companies)
          .where(eq(companies.id, companyId))
          .limit(1);
        if (
          company?.preferredDefaultProvider &&
          (MODEL_PROVIDER_IDS as readonly string[]).includes(company.preferredDefaultProvider)
        ) {
          provider = company.preferredDefaultProvider as ModelProviderId;
        }
      }
      return {
        provider,
        model: normalizeModelForProvider(provider, agentModel),
        resolvedBy: "agent",
      };
    }

    if (connectedRow?.secretId && connectedRow.status === "connected") {
      const provider = assertKnownProvider(connectedRow.provider);
      if (modelProviderSupportsChatStream(provider)) {
        const config = asConfig(connectedRow.config as Record<string, unknown>);
        return {
          provider,
          model: normalizeModelForProvider(
            provider,
            config.defaultModel ?? DEFAULT_MODEL_BY_PROVIDER[provider],
          ),
          resolvedBy: "connected_provider",
        };
      }
    }

    const [company] = await db
      .select({
        preferredDefaultProvider: companies.preferredDefaultProvider,
        preferredDefaultModel: companies.preferredDefaultModel,
      })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);

    if (
      company?.preferredDefaultProvider &&
      company.preferredDefaultModel?.trim() &&
      (MODEL_PROVIDER_IDS as readonly string[]).includes(company.preferredDefaultProvider)
    ) {
      const provider = company.preferredDefaultProvider as ModelProviderId;
      return {
        provider,
        model: normalizeModelForProvider(provider, company.preferredDefaultModel.trim()),
        resolvedBy: "company_preferred",
      };
    }

    return {
      provider: SYSTEM_DEFAULT_PROVIDER,
      model: SYSTEM_DEFAULT_MODEL,
      resolvedBy: "system_default",
    };
  }

  return {
    list: async (companyId: string, actor: ModelProviderActor): Promise<CompanyModelProvider[]> => {
      void actor;
      const rows = await db
        .select()
        .from(companyModelProviders)
        .where(eq(companyModelProviders.companyId, companyId))
        .orderBy(desc(companyModelProviders.isDefault), desc(companyModelProviders.updatedAt));
      return rows.map(toPublic);
    },

    connect: async (
      companyId: string,
      input: ConnectModelProviderInput,
      actor: ModelProviderActor,
    ): Promise<CompanyModelProvider> => {
      assertCanManage(actor);
      const provider = assertKnownProvider(input.provider);

      const existing = await db
        .select()
        .from(companyModelProviders)
        .where(
          and(
            eq(companyModelProviders.companyId, companyId),
            eq(companyModelProviders.provider, provider),
          ),
        )
        .then((rows) => rows[0] ?? null);

      const config: ModelProviderConfig = {
        ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
        ...(input.awsRegion ? { awsRegion: input.awsRegion } : {}),
      };

      let row = existing;
      if (!row) {
        [row] = await db
          .insert(companyModelProviders)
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
          .update(companyModelProviders)
          .set({
            status: "connected",
            config: { ...asConfig(row.config as Record<string, unknown>), ...config } as Record<
              string,
              unknown
            >,
            updatedAt: new Date(),
          })
          .where(eq(companyModelProviders.id, row.id))
          .returning();
      }

      let secretValue: string;
      if (provider === "bedrock") {
        const accessKeyId = input.awsAccessKeyId?.trim();
        const secretAccessKey = input.awsSecretAccessKey?.trim();
        if (!accessKeyId || !secretAccessKey) {
          throw unprocessable("Bedrock requires access key id and secret access key");
        }
        secretValue = JSON.stringify({
          accessKeyId,
          secretAccessKey,
        } satisfies BedrockModelProviderSecret);
      } else {
        if (!input.apiKey?.trim()) {
          throw unprocessable("apiKey is required for this provider");
        }
        secretValue = input.apiKey.trim();
      }

      const secretId = await storeProviderSecret(
        companyId,
        provider,
        secretValue,
        actor,
        row!.secretId,
      );

      [row] = await db
        .update(companyModelProviders)
        .set({ secretId, updatedAt: new Date() })
        .where(eq(companyModelProviders.id, row!.id))
        .returning();

      const makeDefault = input.isDefault ?? !existing;
      if (makeDefault) {
        await clearDefault(companyId, row!.id);
        [row] = await db
          .update(companyModelProviders)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(companyModelProviders.id, row!.id))
          .returning();
      }

      // Sync model-provider policy to Phantom on connect (2-3 retries, backoff).
      // Never blocks the user action — log and continue on failure.
      (async () => {
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            await syncPhantomModelProviderPolicyForCompany(db, companyId);
            break;
          } catch (err) {
            const willRetry = attempt < maxAttempts;
            if (willRetry) {
              await new Promise((resolve) => setTimeout(resolve, attempt * 500));
            } else {
              console.error(
                `[model-providers] Phantom policy sync failed after ${maxAttempts} attempts:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        }
      })().catch(() => {/* fire-and-forget — errors already logged above */});

      return toPublic(row!);
    },

    update: async (
      id: string,
      input: UpdateModelProviderInput,
      actor: ModelProviderActor,
    ): Promise<CompanyModelProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyModelProviders)
        .where(eq(companyModelProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Model provider not found");

      const provider = assertKnownProvider(row.provider);
      const config = { ...asConfig(row.config as Record<string, unknown>) };
      if (input.defaultModel !== undefined) {
        if (input.defaultModel === null) delete config.defaultModel;
        else config.defaultModel = input.defaultModel;
      }
      if (input.awsRegion !== undefined) {
        if (input.awsRegion === null) delete config.awsRegion;
        else config.awsRegion = input.awsRegion;
      }

      let secretId = row.secretId;
      if (provider === "bedrock") {
        if (input.awsAccessKeyId || input.awsSecretAccessKey) {
          const current = row.secretId
            ? parseBedrockSecret(
                await secrets.resolveSecretValue(row.companyId, row.secretId, "latest"),
              )
            : null;
          const next: BedrockModelProviderSecret = {
            accessKeyId: input.awsAccessKeyId?.trim() || current?.accessKeyId || "",
            secretAccessKey: input.awsSecretAccessKey?.trim() || current?.secretAccessKey || "",
          };
          if (!next.accessKeyId || !next.secretAccessKey) {
            throw unprocessable("Bedrock requires access key id and secret access key");
          }
          secretId = await storeProviderSecret(
            row.companyId,
            provider,
            JSON.stringify(next),
            actor,
            row.secretId,
          );
        }
      } else if (input.apiKey) {
        secretId = await storeProviderSecret(
          row.companyId,
          provider,
          input.apiKey,
          actor,
          row.secretId,
        );
      }

      const [updated] = await db
        .update(companyModelProviders)
        .set({
          ...(input.status ? { status: input.status } : {}),
          config: config as Record<string, unknown>,
          secretId,
          updatedAt: new Date(),
        })
        .where(eq(companyModelProviders.id, id))
        .returning();

      return toPublic(updated!);
    },

    setDefault: async (id: string, actor: ModelProviderActor): Promise<CompanyModelProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyModelProviders)
        .where(eq(companyModelProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Model provider not found");
      if (row.status !== "connected" || !row.secretId) {
        throw unprocessable("Only connected model providers can be set as default");
      }
      await clearDefault(row.companyId, row.id);
      const [updated] = await db
        .update(companyModelProviders)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(companyModelProviders.id, id))
        .returning();
      return toPublic(updated!);
    },

    disconnect: async (id: string, actor: ModelProviderActor): Promise<CompanyModelProvider> => {
      assertCanManage(actor);
      const row = await db
        .select()
        .from(companyModelProviders)
        .where(eq(companyModelProviders.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Model provider not found");

      const [updated] = await db
        .update(companyModelProviders)
        .set({
          status: "disconnected",
          isDefault: false,
          updatedAt: new Date(),
        })
        .where(eq(companyModelProviders.id, id))
        .returning();

      return toPublic(updated!);
    },

    /**
     * Model selection without requiring a Connect Provider key.
     *
     * Precedence (stable contract):
     * 1. Explicit request
     * 2. Agent override (adapterConfig.model)
     * 3. Connected provider default
     * 4. Company preferred default
     * 5. System default (openai / gpt-4o)
     */
    resolveCompanyDefaultModel,

    resolveDefaultForConcierge: async (
      companyId: string,
      opts: ResolveCompanyDefaultModelOpts = {},
    ): Promise<ResolvedModelProvider> => {
      // Intent always resolves (company preferred / system default on day-0).
      const intent = await resolveCompanyDefaultModel(companyId, opts);

      const connected = and(
        eq(companyModelProviders.companyId, companyId),
        eq(companyModelProviders.status, "connected"),
      );

      const connectedRows = await db
        .select()
        .from(companyModelProviders)
        .where(connected)
        .orderBy(desc(companyModelProviders.isDefault), desc(companyModelProviders.updatedAt));

      const defaultRow = connectedRows.find((row) => row.isDefault) ?? null;
      const row =
        (defaultRow && modelProviderSupportsChatStream(defaultRow.provider) ? defaultRow : null) ??
        connectedRows.find((candidate) => modelProviderSupportsChatStream(candidate.provider)) ??
        null;

      // Platform / day-0 path: no Connect Provider secret — return intent only.
      if (!row?.secretId || row.status !== "connected") {
        return { provider: intent.provider, model: intent.model };
      }

      const provider = assertKnownProvider(row.provider);
      if (!modelProviderSupportsChatStream(provider)) {
        return { provider: intent.provider, model: intent.model };
      }
      const config = asConfig(row.config as Record<string, unknown>);
      // Prefer precedence-resolved intent when it targets this connected provider;
      // otherwise keep the connected row's configured default for BYOK streaming.
      const model =
        intent.provider === provider
          ? intent.model
          : normalizeModelForProvider(
              provider,
              config.defaultModel ?? DEFAULT_MODEL_BY_PROVIDER[provider],
            );
      const secretRaw = (await secrets.resolveSecretValue(companyId, row.secretId, "latest")).trim();
      if (!secretRaw) {
        return { provider: intent.provider, model: intent.model };
      }

      if (provider === "bedrock") {
        const creds = parseBedrockSecret(secretRaw);
        const region = config.awsRegion?.trim();
        if (!creds || !region) {
          return { provider: intent.provider, model: intent.model };
        }
        return {
          row,
          provider,
          model,
          bedrock: { region, ...creds },
        };
      }

      const apiBaseUrl =
        DEFAULT_API_BASE_BY_PROVIDER[provider] ?? DEFAULT_API_BASE_BY_PROVIDER.openai!;
      return { row, provider, model, apiKey: secretRaw, apiBaseUrl };
    },

    /**
     * Resolve a specific connected provider's raw API key, independent of
     * which provider is set as the company's chat default. Whisper
     * transcription is OpenAI-only regardless of what the company uses for
     * chat, so this can't reuse resolveDefaultForConcierge's
     * default-or-any-chat-capable-provider logic.
     */
    resolveConnectedProvider: async (
      companyId: string,
      provider: ModelProviderId,
    ): Promise<{ apiKey: string } | null> => {
      const [row] = await db
        .select()
        .from(companyModelProviders)
        .where(
          and(
            eq(companyModelProviders.companyId, companyId),
            eq(companyModelProviders.provider, provider),
            eq(companyModelProviders.status, "connected"),
          ),
        )
        .orderBy(desc(companyModelProviders.updatedAt))
        .limit(1);
      if (!row?.secretId) return null;
      const apiKey = (await secrets.resolveSecretValue(companyId, row.secretId, "latest")).trim();
      if (!apiKey) return null;
      return { apiKey };
    },
  };
}
