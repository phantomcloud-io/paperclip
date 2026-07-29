import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authUsers, agentApiKeys, boardApiKeys, companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createProxyPluginJwt } from "../proxy-auth-jwt.js";
import { proxyPluginTokenRoutes } from "../routes/proxy-plugin-token.js";
import { assertCompanyAccess } from "../routes/authz.js";
import { pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
}));

const mockLifecycle = vi.hoisted(() => ({
  load: vi.fn(),
  upgrade: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  assertCheckoutOwner: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("../services/plugin-lifecycle.js", () => ({
  pluginLifecycleManager: () => mockLifecycle,
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => mockIssueService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
}));

vi.mock("../services/live-events.js", () => ({
  publishGlobalLiveEvent: vi.fn(),
}));

function createSelectChain(rowsForTable: (table: unknown) => unknown[]) {
  return {
    from(table: unknown) {
      return {
        where() {
          return Promise.resolve(rowsForTable(table));
        },
      };
    },
  };
}

describe("proxy plugin auth gate", () => {
  const secretEnv = "PAPERCLIP_AGENT_JWT_SECRET";
  const originalSecret = process.env[secretEnv];
  const companyId = "22222222-2222-4222-8222-222222222222";
  const userId = "user-proxy-1";
  const pluginId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    process.env[secretEnv] = "test-secret-proxy-gate";
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env[secretEnv];
    else process.env[secretEnv] = originalSecret;
  });

  it("accepts auth: proxy in plugin manifest schema", () => {
    const parsed = pluginManifestV1Schema.safeParse({
      id: "paperclip.proxy-auth-test",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Proxy Auth Test",
      description: "Routes declaring auth proxy",
      author: "Test",
      categories: ["automation"],
      capabilities: ["api.routes.register"],
      entrypoints: { worker: "dist/worker.js" },
      apiRoutes: [
        {
          routeKey: "approvals.list",
          method: "GET",
          path: "/approvals",
          auth: "proxy",
          capability: "api.routes.register",
          companyResolution: { from: "query", key: "companyId" },
        },
      ],
    } satisfies PaperclipPluginManifestV1);

    expect(parsed.success).toBe(true);
  });

  it("actorMiddleware authenticates a Proxy plugin JWT as a company-scoped board actor", async () => {
    const token = createProxyPluginJwt(userId, companyId);
    expect(token).toBeTruthy();

    const db = {
      select: () =>
        createSelectChain((table) => {
          // boardAuth + agent key lookups miss → fall through to proxy JWT verify
          if (table === boardApiKeys || table === agentApiKeys) return [];
          if (table === instanceUserRoles) return [];
          if (table === companyMemberships) {
            return [{ companyId, membershipRole: "owner", status: "active" }];
          }
          if (table === authUsers) {
            return [{ id: userId, name: "Proxy User", email: "proxy@example.com" }];
          }
          return [];
        }),
    } as any;

    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async () => null,
      }),
    );
    app.get("/actor", (req, res) => {
      res.json(req.actor);
    });
    app.get("/companies/:companyId/ok", (req, res) => {
      assertCompanyAccess(req, req.params.companyId);
      res.json({ ok: true });
    });
    app.use(errorHandler);

    const actorRes = await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${token}`);

    expect(actorRes.status).toBe(200);
    expect(actorRes.body).toMatchObject({
      type: "board",
      userId,
      source: "proxy_jwt",
      companyIds: [companyId],
    });

    const ok = await request(app)
      .get(`/companies/${companyId}/ok`)
      .set("Authorization", `Bearer ${token}`);
    expect(ok.status).toBe(200);

    const denied = await request(app)
      .get("/companies/33333333-3333-4333-8333-333333333333/ok")
      .set("Authorization", `Bearer ${token}`);
    expect(denied.status).toBe(403);
  });

  it("dispatches auth:proxy plugin routes for a proxy_jwt board actor", async () => {
    const [{ pluginRoutes }, { errorHandler: eh }] = await Promise.all([
      import("../routes/plugins.js"),
      import("../middleware/index.js"),
    ]);

    const workerManager = {
      isRunning: vi.fn().mockReturnValue(true),
      call: vi.fn().mockResolvedValue({ status: 200, body: { approvals: [] } }),
    };

    const apiRoutes = {
      id: "paperclip.scoped-api-test",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Scoped API Test",
      description: "proxy auth",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["api.routes.register"],
      entrypoints: { worker: "dist/worker.js" },
      apiRoutes: [
        {
          routeKey: "list-approvals",
          method: "GET",
          path: "/approvals",
          auth: "proxy",
          capability: "api.routes.register",
          companyResolution: { from: "query", key: "companyId" },
        },
      ],
    };

    mockRegistry.getById.mockResolvedValue({
      id: pluginId,
      pluginKey: apiRoutes.id,
      status: "ready",
      manifestJson: apiRoutes,
    });
    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey: apiRoutes.id,
      status: "ready",
      manifestJson: apiRoutes,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "proxy_jwt",
      };
      next();
    });
    app.use(
      "/api",
      pluginRoutes(
        {} as never,
        { installPlugin: vi.fn() } as never,
        undefined,
        undefined,
        undefined,
        { workerManager } as never,
      ),
    );
    app.use(eh);

    const res = await request(app)
      .get(`/api/plugins/${pluginId}/api/approvals?companyId=${companyId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ approvals: [] });
    expect(workerManager.call).toHaveBeenCalled();
  });

  it("exchange endpoint mints a token for an authenticated board member", async () => {
    const db = {
      select: () =>
        createSelectChain((table) => {
          if (table === companyMemberships) {
            return [{ companyId, membershipRole: "owner", status: "active" }];
          }
          return [];
        }),
    } as any;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "session",
      };
      next();
    });
    app.use("/api/proxy", proxyPluginTokenRoutes(db));
    app.use(errorHandler);

    const res = await request(app)
      .post("/api/proxy/plugin-token")
      .send({ companyId });

    expect(res.status).toBe(200);
    expect(res.body.tokenType).toBe("Bearer");
    expect(res.body.companyId).toBe(companyId);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.expiresIn).toBeGreaterThan(0);
  });

  it("exchange endpoint rejects local-board / missing membership", async () => {
    const db = {
      select: () => createSelectChain(() => []),
    } as any;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "local-board",
        source: "local_implicit",
        isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api/proxy", proxyPluginTokenRoutes(db));
    app.use(errorHandler);

    const res = await request(app)
      .post("/api/proxy/plugin-token")
      .send({ companyId });

    expect(res.status).toBe(401);
  });
});
