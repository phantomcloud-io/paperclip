import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { usageRoutes } from "../routes/usage.js";
import { errorHandler } from "../middleware/index.js";

function makeDb() {
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(),
    then: vi.fn((resolve: (rows: unknown[]) => void) => resolve([{ id: "company-a" }])),
  };
  return {
    select: vi.fn(() => selectChain),
    execute: vi.fn(async () => ({ rows: [] })),
  };
}

describe("usage routes", () => {
  it("returns 404 when COGS metrics are disabled", async () => {
    const previous = process.env.PAPERCLIP_COGS_METRICS_ENABLED;
    process.env.PAPERCLIP_COGS_METRICS_ENABLED = "false";
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          kind: "user",
          userId: "user-1",
          companyIds: ["company-a"],
        } as any;
        next();
      });
      app.use("/api", usageRoutes(makeDb() as any));
      app.use(errorHandler);

      const res = await request(app).get("/api/companies/company-a/usage/cogs");
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("cogs_metrics_disabled");
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_COGS_METRICS_ENABLED;
      else process.env.PAPERCLIP_COGS_METRICS_ENABLED = previous;
    }
  });
});
