import { z } from "zod";
import {
  CREDENTIAL_REF_KINDS,
  INTEGRATION_PROVIDERS,
  INTEGRATION_STATUSES,
} from "../constants.js";

export const credentialRefSchema = z
  .object({
    provider: z.string().trim().min(1),
    integrationId: z.string().uuid(),
    kind: z.string().trim().min(1),
    externalRef: z.string().trim().min(1).nullable(),
  })
  .strict();

export const createCompanyIntegrationSchema = z
  .object({
    provider: z.enum(INTEGRATION_PROVIDERS),
    status: z.enum(INTEGRATION_STATUSES).optional().default("connected"),
    externalRef: z.string().trim().min(1).max(500).optional().nullable(),
    secretId: z.string().uuid().optional().nullable(),
    config: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

export const updateCompanyIntegrationSchema = z
  .object({
    status: z.enum(INTEGRATION_STATUSES).optional(),
    externalRef: z.string().trim().min(1).max(500).optional().nullable(),
    secretId: z.string().uuid().optional().nullable(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.status !== undefined ||
      value.externalRef !== undefined ||
      value.secretId !== undefined ||
      value.config !== undefined,
    { message: "At least one field is required" },
  );

export const setAgentIntegrationGrantsSchema = z
  .object({
    grants: z
      .array(
        z
          .object({
            agentId: z.string().uuid(),
            allowed: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();

export type CreateCompanyIntegration = z.infer<typeof createCompanyIntegrationSchema>;
export type UpdateCompanyIntegration = z.infer<typeof updateCompanyIntegrationSchema>;
export type SetAgentIntegrationGrants = z.infer<typeof setAgentIntegrationGrantsSchema>;

export const knownCredentialRefKindSchema = z.enum(CREDENTIAL_REF_KINDS);
