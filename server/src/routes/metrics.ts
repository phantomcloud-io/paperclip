import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  isCogsMetricsEnabled,
  refreshCogsMetrics,
  renderCogsMetrics,
} from "../metrics/cogs-metrics.js";

export function metricsRoutes(db: Db) {
  const router = Router();

  router.get("/", async (_req, res) => {
    if (!isCogsMetricsEnabled()) {
      res.status(404).json({ error: "metrics_disabled" });
      return;
    }
    try {
      await refreshCogsMetrics(db);
    } catch (err) {
      console.error("[paperclip] COGS metrics refresh failed", err);
    }
    res
      .status(200)
      .set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
      .send(renderCogsMetrics());
  });

  return router;
}
