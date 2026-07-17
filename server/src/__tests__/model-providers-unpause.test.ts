import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockModelProviderService = vi.hoisted(() => ({
  connect: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
  setDefault: vi.fn(),
  disconnect: vi.fn(),
}));

const mockSyncPhantomPolicy = vi.hoisted(() => vi.fn());
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/model-providers.js", () => ({
  modelProviderService: () => mockModelProviderService,
}));

vi.mock("../services/phantom-model-provider-policy-sync.js", () => ({
  syncPhantomModelProviderPolicyForCompany: mockSyncPhantomPolicy,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({ resolveSecretValue: vi.fn() }),
}));

vi.mock("../services/model-provider-test.js", () => ({
  testModelProviderKey: vi.fn(),
}));

vi.mock("../middleware/validate.js", () => ({
  validate: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../routes/authz.js", () => ({
  assertBoard: () => {},
  assertCompanyAccess: () => {},
  getActorInfo: () => ({ actorType: "user", actorId: "board-user" }),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

function buildDb() {
  const updateSets: Array<{ table: unknown; fields: unknown }> = [];

  const makeSelectChain = (result: unknown[] = []) => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        then: (fn: (rows: unknown[]) => unknown) => Promise.resolve(fn(result)),
        orderBy: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(result)) })),
      })),
    })),
  });

  const db: any = {
    _updateSets: updateSets,
    select: vi.fn(() => makeSelectChain()),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((fields: unknown) => {
        updateSets.push({ table, fields });
        return {
          where: vi.fn(() => Promise.resolve([])),
        };
      }),
    })),
  };
  return db;
}

async function createApp(db: ReturnType<typeof buildDb>) {
  const { modelProviderRoutes } = await import("../routes/model-providers.js");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => {
    req.actor = {
      type: "board",
      userId: "board-user",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: true,
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    };
    next();
  });
  app.use("/api", modelProviderRoutes(db));
  return app;
}

describe("clearTrialExhaustedPauseIfNeeded on provider connect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSyncPhantomPolicy.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("calls db.update(companies) with status=active and pauseReason=null after provider connect", async () => {
    const db = buildDb();
    mockModelProviderService.connect.mockResolvedValue({
      id: "mp-1",
      companyId: "company-1",
      provider: "anthropic",
      status: "connected",
    });

    const app = await createApp(db);
    const res = await request(app)
      .post("/api/companies/company-1/model-providers")
      .send({ provider: "anthropic", apiKey: "sk-test" });

    expect(res.status).toBe(201);
    const unpauseUpdate = db._updateSets.find(
      (u: any) =>
        typeof u.fields === "object" &&
        u.fields !== null &&
        (u.fields as any).status === "active" &&
        (u.fields as any).pauseReason === null,
    );
    expect(unpauseUpdate).toBeDefined();
  });
});
