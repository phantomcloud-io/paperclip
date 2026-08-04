import { z } from "zod";

/**
 * Structural validator for a Paperclip-issued HydrationGrant (Lane E / P6).
 * Cryptographic verify+spend remains Nest-side (SEC-DEC-707); this schema only
 * gates persistence onto interaction result / run-task wake context.
 */
export const hydrationGrantSchema = z.object({
  grantId: z.string().uuid(),
  issuer: z.literal("paperclip"),
  deviceId: z.string().trim().min(1).max(200),
  profileId: z.string().trim().min(1).max(200),
  siteBindingIds: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  companyId: z.string().uuid(),
  projectId: z.string().uuid().nullable(),
  allowedRuntimeRegion: z.string().trim().min(1).max(120).nullable(),
  // WHY: Nest run-task spend fails closed on empty caps (HYDRATION_GRANT_SCOPE_DENIED).
  // Reject at Face ID persist / attach parse so pre-#206 empty grants never reattach.
  allowedCapabilities: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
  issuedAt: z.string().datetime({ offset: true }),
  notBefore: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  maxActivations: z.number().int().positive().nullable(),
  policyVersion: z.number().int().positive(),
  nonce: z.string().trim().min(1).max(200),
  signature: z.string().trim().min(1).max(4000),
  applicationClientId: z.string().trim().min(1).max(200),
  browserRuntimeId: z.string().trim().min(1).max(200).nullable().optional(),
  executionId: z.string().trim().min(1).max(200).nullable().optional(),
  allowedOperation: z.string().trim().min(1).max(120),
  /**
   * Optional navigate hostname (Gate C). Nested issuerMac bytes omit when
   * absent — keep optional so pre-host grants still parse.
   */
  host: z.string().trim().min(1).max(255).nullable().optional(),
  issuerMac: z.string().trim().min(1).max(4000),
}).superRefine((value, ctx) => {
  const hasRuntimeSubject =
    (typeof value.browserRuntimeId === "string" && value.browserRuntimeId.length > 0)
    || (typeof value.executionId === "string" && value.executionId.length > 0);
  if (!hasRuntimeSubject) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "browserRuntimeId or executionId is required",
      path: ["browserRuntimeId"],
    });
  }
});

export type HydrationGrantInput = z.infer<typeof hydrationGrantSchema>;
