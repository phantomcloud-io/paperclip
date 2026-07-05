import { z } from "zod";
import { MODEL_PROVIDER_IDS, MODEL_PROVIDER_STATUSES } from "../constants.js";

export const modelProviderConfigSchema = z
  .object({
    defaultModel: z.string().trim().min(1).max(200).optional(),
    awsRegion: z.string().trim().min(1).max(32).optional(),
  })
  .strict();

const connectBaseSchema = z.object({
  provider: z.enum(MODEL_PROVIDER_IDS),
  apiKey: z.string().trim().min(1).max(500).optional(),
  awsRegion: z.string().trim().min(1).max(32).optional(),
  awsAccessKeyId: z.string().trim().min(1).max(128).optional(),
  awsSecretAccessKey: z.string().trim().min(1).max(500).optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  isDefault: z.boolean().optional(),
});

export const connectModelProviderSchema = connectBaseSchema.superRefine((data, ctx) => {
  if (data.provider === "bedrock") {
    if (!data.awsRegion) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "awsRegion is required for Bedrock",
        path: ["awsRegion"],
      });
    }
    if (!data.awsAccessKeyId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "awsAccessKeyId is required for Bedrock",
        path: ["awsAccessKeyId"],
      });
    }
    if (!data.awsSecretAccessKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "awsSecretAccessKey is required for Bedrock",
        path: ["awsSecretAccessKey"],
      });
    }
    return;
  }
  if (!data.apiKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "apiKey is required for this provider",
      path: ["apiKey"],
    });
  }
});

export const updateModelProviderSchema = z
  .object({
    apiKey: z.string().trim().min(1).max(500).optional(),
    awsRegion: z.string().trim().min(1).max(32).nullable().optional(),
    awsAccessKeyId: z.string().trim().min(1).max(128).optional(),
    awsSecretAccessKey: z.string().trim().min(1).max(500).optional(),
    defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
    status: z.enum(MODEL_PROVIDER_STATUSES).optional(),
  })
  .strict();

export type ConnectModelProviderInput = z.infer<typeof connectModelProviderSchema>;
export type UpdateModelProviderInput = z.infer<typeof updateModelProviderSchema>;

/** JSON stored in company_secrets for Bedrock IAM credentials. */
export interface BedrockModelProviderSecret {
  accessKeyId: string;
  secretAccessKey: string;
}
