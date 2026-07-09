import { z } from "zod";
import { RUNTIME_PROVIDER_IDS, RUNTIME_PROVIDER_STATUSES } from "../constants.js";

export const runtimeProviderConfigSchema = z
  .object({
    agentRuntimeSlug: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const connectRuntimeProviderSchema = z
  .object({
    provider: z.enum(RUNTIME_PROVIDER_IDS),
    apiKey: z.string().trim().min(1).max(500),
    agentRuntimeSlug: z.string().trim().min(1).max(200).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const updateRuntimeProviderSchema = z
  .object({
    apiKey: z.string().trim().min(1).max(500).optional(),
    agentRuntimeSlug: z.string().trim().min(1).max(200).nullable().optional(),
    status: z.enum(RUNTIME_PROVIDER_STATUSES).optional(),
  })
  .strict();

export type ConnectRuntimeProviderInput = z.infer<typeof connectRuntimeProviderSchema>;
export type UpdateRuntimeProviderInput = z.infer<typeof updateRuntimeProviderSchema>;
