import { Router } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyModelProviders } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { internalServiceAuth, type InternalServiceAuthOptions } from "../middleware/internal-service-auth.js";
import { providerExecutionAuthorizationService } from "../services/provider-execution-authorizations.js";

/**
 * Internal lifecycle endpoints the Phantom control plane pushes execution
 * authorization events to. This is the ORDERED STATE MACHINE ingest (the
 * liveness boundary) — NOT the resolve endpoint. Authenticated by the trusted
 * Phantom service-caller gate (`internalServiceAuth`), NOT the agent/board auth.
 *
 * Mounted OUTSIDE `/api` at `/internal/provider-executions`. Bodies are validated
 * with strict zod schemas (unknown fields are rejected).
 */

const sequence = z.number().int().nonnegative();
const optionalUuid = z.string().uuid().nullish();

const authorizeSchema = z
  .object({
    executionId: z.string().min(1),
    attemptId: z.string().min(1),
    sequence,
    idempotencyKey: z.string().min(1),
    companyId: z.string().uuid(),
    agentId: z.string().min(1).nullish(),
    runId: z.string().min(1).nullish(),
    providerConnectionId: optionalUuid,
    credentialRefIntegrationId: optionalUuid,
    secretId: optionalUuid,
    ttlMs: z.number().int().positive().optional(),
  })
  .strict();

const heartbeatSchema = z
  .object({
    executionId: z.string().min(1),
    attemptId: z.string().min(1),
    sequence,
    idempotencyKey: z.string().min(1),
    ttlMs: z.number().int().positive().optional(),
  })
  .strict();

const terminateSchema = z
  .object({
    executionId: z.string().min(1),
    attemptId: z.string().min(1),
    sequence: sequence.optional(),
    idempotencyKey: z.string().min(1).optional(),
  })
  .strict();

export type ProviderExecutionRoutesOptions = {
  /** Test seam for the service-caller allowlist; prod reads the env allowlist. */
  serviceAuth?: InternalServiceAuthOptions;
};

export function providerExecutionRoutes(
  db: Db,
  options: ProviderExecutionRoutesOptions = {},
): Router {
  const router = Router();
  const service = providerExecutionAuthorizationService(db);

  // Every route in this group requires the trusted service caller.
  router.use(internalServiceAuth(options.serviceAuth));

  router.post("/authorize", validate(authorizeSchema), async (req, res) => {
    const input = { ...(req.body as z.infer<typeof authorizeSchema>) };
    // Phantom knows only the credentialRefIntegrationId (the companyModelProviders
    // projection row id) from FROZEN execution state — never Paperclip-internal
    // ids. Freeze the custody pointers (providerConnectionId + secretId) from the
    // projection AT authorize time, so the binding tuple carries them for Build-2's
    // shared-secret integrity check. Explicitly-supplied values win (test seam);
    // if the projection is absent the pointers stay null and resolve denies later.
    if (input.credentialRefIntegrationId && (!input.providerConnectionId || !input.secretId)) {
      const [projection] = await db
        .select({
          providerConnectionId: companyModelProviders.providerConnectionId,
          secretId: companyModelProviders.secretId,
        })
        .from(companyModelProviders)
        .where(
          and(
            eq(companyModelProviders.id, input.credentialRefIntegrationId),
            eq(companyModelProviders.companyId, input.companyId),
          ),
        )
        .limit(1);
      if (projection) {
        input.providerConnectionId = input.providerConnectionId ?? projection.providerConnectionId;
        input.secretId = input.secretId ?? projection.secretId;
      }
    }
    const record = await service.authorize(input);
    res.json({ record });
  });

  router.post("/heartbeat", validate(heartbeatSchema), async (req, res) => {
    const record = await service.heartbeat(req.body);
    res.json({ record });
  });

  router.post("/terminate", validate(terminateSchema), async (req, res) => {
    const record = await service.terminate(req.body);
    res.json({ record });
  });

  return router;
}
