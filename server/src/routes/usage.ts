import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { cogsUsageService } from "../services/cogs-usage.js";
import { isCogsMetricsEnabled } from "../metrics/cogs-metrics.js";
import { assertCompanyAccess } from "./authz.js";

export function usageRoutes(db: Db) {
  const router = Router();
  const usage = cogsUsageService(db);

  router.get("/companies/:companyId/usage/cogs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    if (!isCogsMetricsEnabled()) {
      res.status(404).json({ error: "cogs_metrics_disabled" });
      return;
    }

    const rollup = await usage.monthlyRollup(companyId);
    res.json(rollup);
  });

  return router;
}
