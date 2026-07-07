import { z } from "zod";

export const qaBoardSessionBridgeRequestSchema = z
  .object({
    /** Active human member user id to impersonate for board-scoped QA APIs. */
    memberUserId: z.string().min(1),
  })
  .strict();

export type QaBoardSessionBridgeRequest = z.infer<typeof qaBoardSessionBridgeRequestSchema>;

export const qaBoardSessionBridgeResponseSchema = z
  .object({
    boardSessionToken: z.string(),
    expiresAt: z.string().datetime(),
    memberUserId: z.string(),
    memberUserEmail: z.string().nullable(),
    companyId: z.string().uuid(),
    runId: z.string().uuid(),
  })
  .strict();

export type QaBoardSessionBridgeResponse = z.infer<typeof qaBoardSessionBridgeResponseSchema>;
