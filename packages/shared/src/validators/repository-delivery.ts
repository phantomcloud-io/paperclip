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

/**
 * Wire type 3 (delivery observation). Deliberately NOT `.strict()`, unlike the
 * materialization schemas above: this receipt crosses four repositories, and a newer worker
 * adding a field must not make an entire honest receipt unreadable — that would turn a real
 * delivery into "nothing shipped", which is the exact failure this lane exists to end. Zod's
 * default strips unknown keys, so an unrecognized field is ignored rather than trusted.
 *
 * Fail-closed where it matters instead: `observationStatus` accepts only the literal
 * "observed"; anything else (missing, misspelled, hostile) is normalized to "unobservable",
 * and an unobservable entry's push claims are discarded in the evaluator.
 */
export const repositoryDeliveryCommitFactSchema = z.object({
  sha: z.string().trim().min(1),
  subject: z.string().nullish(),
  authorName: z.string().nullish(),
  authorEmail: z.string().nullish(),
  committedAt: z.string().nullish(),
  filesChanged: z.number().int().nonnegative().nullish(),
});

export const repositoryDeliveryPushedRefSchema = z.object({
  // Never defaults to "origin": this field is the host-pinned clone URL that was actually
  // interrogated, so inventing a local remote NAME would misrepresent the provenance of
  // the one fact the delivery decision rests on.
  remote: z.string().trim().default(""),
  ref: z.string().trim().min(1),
  commit: z.string().trim().min(1),
  /**
   * What the same remote reported at this ref BEFORE the model ran; absent when the ref
   * did not exist. Declared here or zod strips it: this schema is non-strict, and zod's
   * default is to DROP unknown keys, so an undeclared field vanishes silently at the last
   * hop of a four-repo chain. The push-vs-pull decision is made in Phantom, but the
   * deciding side must be able to see and re-verify the fact it rests on.
   */
  // .nullish(), matching every other optional field on this contract. A stricter
  // .optional() would reject an explicit null, and because this sits inside
  // z.array(...) inside the repo object, ONE null here would fail the entire receipt
  // parse and turn a real delivery into "receipt_missing".
  previousCommit: z.string().trim().nullish(),
  verifiedBy: z.string().trim().min(1),
});

export const repositoryDeliveryRepoObservationSchema = z.object({
  name: z.string().trim().min(1),
  url: z.string().nullish(),
  baseCommit: z.string().nullish(),
  headCommit: z.string().nullish(),
  newCommits: z.array(repositoryDeliveryCommitFactSchema).nullish(),
  workingTreeDirty: z.boolean().nullish(),
  uncommittedFiles: z.number().int().nonnegative().nullish(),
  localBranches: z.array(z.string()).nullish(),
  pushedRefs: z.array(repositoryDeliveryPushedRefSchema).nullish(),
  observationStatus: z
    .unknown()
    .transform((value) => (value === "observed" ? "observed" : "unobservable")),
  observationFailureReason: z.string().nullish(),
});

export const repositoryDeliveryReceiptSchema = z.object({
  version: z.number().nullish(),
  repos: z.array(repositoryDeliveryRepoObservationSchema),
});

/**
 * Parse the worker's delivery-observation receipt. Returns null when absent or unusable —
 * the caller must read null as "no delivery evidence", never as "nothing was delivered".
 */
export function parseRepositoryDeliveryReceipt(
  value: unknown,
): z.infer<typeof repositoryDeliveryReceiptSchema> | null {
  const parsed = repositoryDeliveryReceiptSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.repos.length > 0 ? parsed.data : null;
}
