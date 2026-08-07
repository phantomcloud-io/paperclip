import { z } from "zod";
import { credentialRefSchema } from "./company-integrations.js";
import { REPOSITORY_DELIVERY_CONTRACT_VERSION } from "../types/repository-delivery.js";

const commitSha = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{7,64}$/i, "commit must be a hex commit sha");

export const repositoryDeliveryItemSchema = z
  .object({
    name: z.string().trim().min(1),
    url: z
      .string()
      .trim()
      .url()
      .refine((u) => u.startsWith("https://"), "repo url must be https"),
    requestedRef: z.string().trim().min(1),
    commit: commitSha,
    credentialRef: credentialRefSchema,
    workspaceSubdir: z
      .string()
      .trim()
      .min(1)
      .refine(
        (s) => !s.startsWith("/") && !s.includes("..") && !s.includes("\\"),
        "workspaceSubdir must be a safe relative path",
      ),
  })
  .strict();

export const repositoryDeliverySpecSchema = z
  .object({
    version: z.literal(REPOSITORY_DELIVERY_CONTRACT_VERSION),
    companyId: z.string().uuid(),
    projectId: z.string().uuid(),
    issueId: z.string().uuid(),
    repos: z.array(repositoryDeliveryItemSchema).min(1),
  })
  .strict();

export const repositoryMaterializationResultSchema = z
  .object({
    name: z.string().trim().min(1),
    url: z.string().trim().min(1),
    requestedRef: z.string().trim().min(1),
    resolvedCommit: commitSha.nullable(),
    status: z.enum(["materialized", "failed"]),
    failureKind: z.enum(["credentials", "clone", "ref", "disk", "setup"]).nullish(),
    failureReason: z.string().nullish(),
    path: z.string().nullish(),
  })
  .strict();

export const repositoryMaterializationReceiptSchema = z
  .object({
    version: z.literal(REPOSITORY_DELIVERY_CONTRACT_VERSION),
    allMaterialized: z.boolean(),
    repos: z.array(repositoryMaterializationResultSchema),
  })
  .strict();

export function parseRepositoryMaterializationReceipt(
  value: unknown,
): z.infer<typeof repositoryMaterializationReceiptSchema> | null {
  const parsed = repositoryMaterializationReceiptSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Explicit, provenance-bearing task repository scope persisted on
 * `issues.repo_scope`. Accepted on issue create/update; back-filled
 * `projectWorkspaceId` must NOT be routed here (it carries no intent).
 */
export const issueRepoScopeSchema = z
  .object({
    source: z.literal("explicit"),
    workspaceIds: z.array(z.string().uuid()).min(1),
  })
  .strict();

export function parseIssueRepoScope(
  value: unknown,
): z.infer<typeof issueRepoScopeSchema> | null {
  const parsed = issueRepoScopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
