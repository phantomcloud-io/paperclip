import { Router } from "express";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships } from "@paperclipai/db";
import { z } from "zod";
import { createProxyPluginJwt, proxyPluginJwtTtlSeconds } from "../proxy-auth-jwt.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { badRequest, forbidden, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";

const exchangeSchema = z.object({
  companyId: z.string().uuid(),
});

/**
 * Exchange a board better-auth session for a company-scoped Proxy plugin JWT.
 *
 * Cookie (or other board actor) is required once at exchange time. Subsequent
 * plugin calls use `Authorization: Bearer` so RN Cookie drops no longer bite.
 */
export function proxyPluginTokenRoutes(db: Db) {
  const router = Router();

  router.post("/plugin-token", validate(exchangeSchema), async (req, res) => {
    assertBoard(req);
    const userId = req.actor.userId?.trim();
    if (!userId || userId === "local-board") {
      // local_trusted has no real user — minting a Proxy JWT is meaningless.
      throw unauthorized("Authenticated board user required");
    }

    const { companyId } = req.body as z.infer<typeof exchangeSchema>;
    assertCompanyAccess(req, companyId);

    const membership = await db
      .select({
        companyId: companyMemberships.companyId,
        membershipRole: companyMemberships.membershipRole,
        status: companyMemberships.status,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (!membership) {
      throw forbidden("Active company membership required");
    }

    const token = createProxyPluginJwt(userId, companyId);
    if (!token) {
      throw badRequest("Proxy plugin token signing is not configured (missing JWT secret)");
    }

    const expiresIn = proxyPluginJwtTtlSeconds();
    res.json({
      token,
      companyId,
      expiresIn,
      tokenType: "Bearer",
    });
  });

  return router;
}
