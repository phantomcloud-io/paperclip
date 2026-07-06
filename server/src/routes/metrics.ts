import { Router } from "express";
import { isCogsMetricsEnabled, renderCogsMetrics } from "../metrics/cogs-metrics.js";

export function metricsRoutes() {
  const router = Router();

  router.get("/", (_req, res) => {
    if (!isCogsMetricsEnabled()) {
      res.status(404).json({ error: "metrics_disabled" });
      return;
    }
    res
      .status(200)
      .set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
      .send(renderCogsMetrics());
  });

  return router;
}
