import { z } from "zod";
import {
  CREDENTIAL_REF_ACCESS_LEVELS,
  CREDENTIAL_REF_KINDS,
  CREDENTIAL_REF_PURPOSES,
  GITHUB_CONTENTS_PERMISSIONS,
  GOOGLE_DRIVE_ACCESS_LEVELS,
  INTEGRATION_PROVIDERS,
  INTEGRATION_STATUSES,
} from "../constants.js";

const githubContentsPermissionSchema = z.enum(GITHUB_CONTENTS_PERMISSIONS);

const idLikeSchema = z
  .union([z.string().trim().min(1).max(100), z.number().int().positive()])
  .transform((value) => String(value));

const repoListSchema = z.array(z.string().trim().min(1).max(500)).max(500);

const awsRoleArnSchema = z
  .string()
  .trim()
  .min(20)
  .max(500)
  .regex(/^arn:aws:iam::\d{12}:role\/.+$/, { message: "must be a valid IAM role ARN" });

export const awsIntegrationConfigSchema = z
  .object({
    workerPrincipalArn: awsRoleArnSchema.optional(),
    externalId: z.string().trim().min(1).max(256),
    region: z.string().trim().min(1).max(32).optional().default("us-east-1"),
    sessionDurationSeconds: z.number().int().min(900).max(3600).optional().default(3600),
    sessionTags: z.record(z.string().trim().min(1).max(128), z.string().trim().min(1).max(256)).optional(),
  })
  .strict();

export const createAwsIntegrationSchema = z
  .object({
    provider: z.literal("aws"),
    status: z.enum(INTEGRATION_STATUSES).optional().default("connected"),
    externalRef: awsRoleArnSchema,
    secretId: z.string().uuid().optional().nullable(),
    config: awsIntegrationConfigSchema,
  })
  .strict();

const pemPrivateKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(50_000)
  .refine(
    (value) =>
      /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/.test(value) &&
      /END (?:RSA |EC |OPENSSH )?PRIVATE KEY/.test(value),
    { message: "privateKey must be a PEM-encoded private key" },
  );

export const credentialRefSchema = z
  .object({
    provider: z.string().trim().min(1),
    integrationId: z.string().uuid(),
    kind: z.string().trim().min(1),
    externalRef: z.string().trim().min(1).nullable(),
    purpose: z.string().trim().min(1),
    requestedAccess: z.enum(CREDENTIAL_REF_ACCESS_LEVELS).optional(),
  })
  .strict();

/** Path B token-issue request body (PaperclipCredentialProvider → Paperclip). */
export const issueIntegrationCredentialTokenSchema = z
  .object({
    purpose: z.enum(CREDENTIAL_REF_PURPOSES),
    requestedAccess: z.enum(CREDENTIAL_REF_ACCESS_LEVELS).optional().default("read"),
    agentId: z.string().uuid(),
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
  .strict()
  .superRefine((value, ctx) => {
    if (value.provider !== "aws") return;
    const parsed = createAwsIntegrationSchema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue(issue);
      }
    }
  });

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

/** Start GitHub App manifest auto-create (primary connect path). */
export const githubManifestStartSchema = z
  .object({
    /** Create the app under an org instead of the user account. */
    orgLogin: z.string().trim().min(1).max(200).optional(),
    /** github.com (default) or GHES hostname. */
    githubHost: z.string().trim().min(1).max(200).optional(),
    /**
     * Repository contents permission for the GitHub App manifest.
     * Defaults to read-only; write enables direct push (no PR required).
     */
    contentsPermission: githubContentsPermissionSchema.optional().default("read"),
    /** Deep-link or HTTPS URL to redirect after install completes (mobile in-app browser). */
    returnUrl: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

/** Exchange one-time manifest code after GitHub redirects back. */
export const githubManifestCallbackSchema = z
  .object({
    /** Optional when `state` is present (manifest redirect_url cannot carry query params). */
    integrationId: z.string().uuid().optional(),
    code: z.string().trim().min(1).max(200),
    state: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.integrationId || value.state), {
    message: "integrationId or state is required",
  });

/** Persist installation id + selected repos after install-on-repos. */
export const githubInstallCompleteSchema = z
  .object({
    /** Optional when `state` is present or a single awaiting_install row exists. */
    integrationId: z.string().uuid().optional(),
    installationId: idLikeSchema,
    repos: repoListSchema.optional(),
    accountLogin: z.string().trim().min(1).max(200).optional(),
    state: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const githubTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) =>
      /^(?:ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)/.test(value) || /^glpat-/.test(value),
    { message: "token must look like a GitHub personal access token (ghp_*, github_pat_*, etc.)" },
  );

/** Optional PAT preview for local dev test-before-save. */
export const githubConnectionTestSchema = z
  .object({
    token: githubTokenSchema.optional(),
    githubHost: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/** Legacy PAT path (disabled unless PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED=1). Prefer GitHub App connect. */
export const githubPatConfigureSchema = z
  .object({
    token: githubTokenSchema,
    githubHost: z.string().trim().min(1).max(200).optional(),
    contentsPermission: githubContentsPermissionSchema.optional().default("read"),
  })
  .strict();

/** Secondary path: manually configure an existing GitHub App / GHES. */
export const githubManualConfigureSchema = z
  .object({
    appId: idLikeSchema,
    installationId: idLikeSchema,
    privateKey: pemPrivateKeySchema,
    /** Optional API base (https://api.github.com or GHES /api/v3). */
    apiBaseUrl: z.string().trim().url().max(500).optional(),
    /** Optional github.com / GHES hostname when apiBaseUrl is omitted. */
    githubHost: z.string().trim().min(1).max(200).optional(),
    repos: repoListSchema.optional(),
    clientId: z.string().trim().min(1).max(200).optional(),
    webhookSecret: z.string().trim().min(1).max(500).optional(),
    /**
     * Declared contents permission of the existing app (Paperclip cannot change it).
     * Defaults to read-only.
     */
    contentsPermission: githubContentsPermissionSchema.optional().default("read"),
  })
  .strict();

/** Start Google Drive OAuth connect (company tool access, not SSO). */
export const googleDriveOAuthStartSchema = z
  .object({
    driveAccess: z.enum(GOOGLE_DRIVE_ACCESS_LEVELS).optional().default("read"),
    rootFolderId: z.string().trim().min(1).max(200).optional(),
    /** Company's Google Cloud OAuth client (Web application). */
    clientId: z.string().trim().min(1).max(500).optional(),
    clientSecret: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (!value.clientId && !value.clientSecret) ||
      (Boolean(value.clientId) && Boolean(value.clientSecret)),
    { message: "clientId and clientSecret must both be provided" },
  );

/** Exchange Google OAuth callback query parameters. */
export const googleDriveOAuthCallbackSchema = z
  .object({
    code: z.string().trim().min(1).max(500),
    state: z.string().trim().min(1).max(200),
  })
  .strict();

export type CreateCompanyIntegration = z.infer<typeof createCompanyIntegrationSchema>;
export type CreateAwsIntegration = z.infer<typeof createAwsIntegrationSchema>;
export type UpdateCompanyIntegration = z.infer<typeof updateCompanyIntegrationSchema>;
export type SetAgentIntegrationGrants = z.infer<typeof setAgentIntegrationGrantsSchema>;
export type GitHubManifestStart = z.infer<typeof githubManifestStartSchema>;
export type GitHubManifestCallback = z.infer<typeof githubManifestCallbackSchema>;
export type GitHubInstallComplete = z.infer<typeof githubInstallCompleteSchema>;
export type GitHubManualConfigure = z.infer<typeof githubManualConfigureSchema>;
export type GitHubPatConfigure = z.infer<typeof githubPatConfigureSchema>;
export type GoogleDriveOAuthStart = z.infer<typeof googleDriveOAuthStartSchema>;
export type GoogleDriveOAuthCallback = z.infer<typeof googleDriveOAuthCallbackSchema>;
/** Input shape for token-issue (requestedAccess optional; defaults to read). */
export type IssueIntegrationCredentialToken = z.input<typeof issueIntegrationCredentialTokenSchema>;

export const knownCredentialRefKindSchema = z.enum(CREDENTIAL_REF_KINDS);
