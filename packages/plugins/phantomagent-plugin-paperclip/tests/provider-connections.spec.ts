import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginApiRequestInput, ProviderSignInSessionDto } from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { hasProviderSignInEntitlement, readProviderSignInCapability } from "../src/billing.js";

const BOARD_USER_ID = "board-user-1";
const COMPANY_ID = "company-real";

const ENV_KEYS = [
  "PROXY_PROVIDER_SIGN_IN",
  "PROXY_BILLING_EXEMPT_SUBJECTS",
  "PROXY_BILLING_EXEMPT_EMAILS",
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  vi.restoreAllMocks();
});

/** HttpError-shaped throwable, exactly what `providerConnectionsService` raises. */
function httpError(status: number, message: string, code?: string) {
  const err = new Error(message) as Error & { status: number; details?: { code: string } };
  err.status = status;
  if (code) err.details = { code };
  return err;
}

function sessionDto(overrides: Partial<ProviderSignInSessionDto> = {}): ProviderSignInSessionDto {
  return {
    sessionId: "psi-1",
    connectionId: "conn-1",
    interactionId: null,
    issueId: null,
    provider: "anthropic",
    status: "starting",
    completion: "code_entry",
    authorizationUrl: null,
    authorizationUrlExpiresAt: null,
    userCode: null,
    providerRowId: null,
    failureCode: null,
    failureMessage: null,
    ...overrides,
  };
}

type ProviderConnectionsFake = {
  createConnection: ReturnType<typeof vi.fn>;
  startAuthenticationSession: ReturnType<typeof vi.fn>;
  getSession: ReturnType<typeof vi.fn>;
  getActiveSession: ReturnType<typeof vi.fn>;
  cancelSession: ReturnType<typeof vi.fn>;
};

/**
 * Build the worker with a controllable `ctx.providerConnections` fake. `setup`
 * stores the harness ctx as the module-level plugin context, and onApiRequest
 * reads `ctx.providerConnections` lazily, so overriding the property is enough.
 */
async function setupWorker(fake: Partial<ProviderConnectionsFake> = {}) {
  const harness = createTestHarness({ manifest });
  const providerConnections: ProviderConnectionsFake = {
    createConnection: vi.fn(),
    startAuthenticationSession: vi.fn(),
    getSession: vi.fn(),
    getActiveSession: vi.fn(),
    cancelSession: vi.fn(),
    ...fake,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  harness.ctx.providerConnections = providerConnections as any;
  await plugin.definition.setup?.(harness.ctx);
  return { harness, providerConnections };
}

function apiInput(overrides: Partial<PluginApiRequestInput> = {}): PluginApiRequestInput {
  return {
    routeKey: "create-provider-connection",
    method: "POST",
    path: "/provider-connections",
    params: {},
    query: {},
    body: {},
    actor: {
      actorType: "user",
      actorId: BOARD_USER_ID,
      userId: BOARD_USER_ID,
      agentId: null,
      runId: null,
      email: "member@example.com",
    },
    companyId: COMPANY_ID,
    headers: {},
    ...overrides,
  };
}

describe("provider sign-in entitlement helpers", () => {
  it("prefers the server switch over billingExempt", () => {
    // Switch beats exempt in both directions (Creator is the whole audience today).
    expect(hasProviderSignInEntitlement({ providerSignIn: true, billingExempt: false })).toBe(true);
    expect(hasProviderSignInEntitlement({ providerSignIn: false, billingExempt: true })).toBe(false);
  });

  it("falls back to billingExempt when the switch is unset", () => {
    expect(hasProviderSignInEntitlement({ billingExempt: true })).toBe(true);
    expect(hasProviderSignInEntitlement({ billingExempt: false })).toBe(false);
  });

  it("reads the PROXY_PROVIDER_SIGN_IN kill switch", () => {
    expect(readProviderSignInCapability({ PROXY_PROVIDER_SIGN_IN: "on" })).toBe(true);
    expect(readProviderSignInCapability({ PROXY_PROVIDER_SIGN_IN: "true" })).toBe(true);
    expect(readProviderSignInCapability({ PROXY_PROVIDER_SIGN_IN: "off" })).toBe(false);
    expect(readProviderSignInCapability({ PROXY_PROVIDER_SIGN_IN: "false" })).toBe(false);
    expect(readProviderSignInCapability({})).toBeUndefined();
    expect(readProviderSignInCapability({ PROXY_PROVIDER_SIGN_IN: "maybe" })).toBeUndefined();
  });
});

describe("provider connection api routes", () => {
  it("declares all five provider-connection routes resolving company from the actor", () => {
    const routeKeys = new Set([
      "create-provider-connection",
      "start-provider-auth-session",
      "get-provider-auth-session",
      "get-active-provider-auth-session",
      "cancel-provider-auth-session",
    ]);
    const routes = (manifest.apiRoutes ?? []).filter((route) => routeKeys.has(route.routeKey));
    expect(routes).toHaveLength(5);
    for (const route of routes) {
      expect(route.auth).toBe("proxy");
      expect(route.capability).toBe("api.routes.register");
      expect(route.companyResolution).toEqual({ from: "actorCompany" });
    }
    expect(manifest.capabilities).toContain("provider.connections.manage");
  });

  it("denies create for a non-exempt member with the switch unset (403 + code)", async () => {
    const { providerConnections } = await setupWorker();
    const res = await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "anthropic" } }),
    );
    expect(res?.status).toBe(403);
    expect(res?.body).toEqual({
      error: "Provider sign-in is not enabled for this account.",
      code: "PROVIDER_SIGN_IN_REQUIRED",
    });
    expect(providerConnections.createConnection).not.toHaveBeenCalled();
  });

  it("allows create for a billing-exempt actor and returns 201", async () => {
    process.env.PROXY_BILLING_EXEMPT_SUBJECTS = BOARD_USER_ID;
    const connection = { id: "conn-1", provider: "anthropic", status: "pending", authenticationMethod: "oauth" };
    const { providerConnections } = await setupWorker({
      createConnection: vi.fn().mockResolvedValue(connection),
    });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "anthropic" } }),
    );
    expect(res?.status).toBe(201);
    expect(res?.body).toEqual(connection);
    expect(providerConnections.createConnection).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      ownerUserId: BOARD_USER_ID,
      provider: "anthropic",
    });
  });

  it("switch 'off' denies even a billing-exempt actor", async () => {
    process.env.PROXY_PROVIDER_SIGN_IN = "off";
    process.env.PROXY_BILLING_EXEMPT_SUBJECTS = BOARD_USER_ID;
    const { providerConnections } = await setupWorker();
    const res = await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "anthropic" } }),
    );
    expect(res?.status).toBe(403);
    expect((res?.body as { code?: string }).code).toBe("PROVIDER_SIGN_IN_REQUIRED");
    expect(providerConnections.createConnection).not.toHaveBeenCalled();
  });

  it("rejects an unsupported provider with 400 before any entitlement check", async () => {
    const { providerConnections } = await setupWorker();
    const res = await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "gemini" } }),
    );
    expect(res?.status).toBe(400);
    expect(providerConnections.createConnection).not.toHaveBeenCalled();
  });

  it("surfaces the 409 already-connected code from the control-plane service", async () => {
    process.env.PROXY_BILLING_EXEMPT_SUBJECTS = BOARD_USER_ID;
    const { providerConnections } = await setupWorker({
      createConnection: vi.fn().mockRejectedValue(
        httpError(409, "This provider is already connected.", "PROVIDER_ALREADY_CONNECTED"),
      ),
    });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "anthropic" } }),
    );
    expect(res?.status).toBe(409);
    expect(res?.body).toEqual({
      error: "This provider is already connected.",
      code: "PROVIDER_ALREADY_CONNECTED",
    });
    expect(providerConnections.createConnection).toHaveBeenCalledTimes(1);
  });

  it("derives companyId from the actor scope, never the request body", async () => {
    process.env.PROXY_BILLING_EXEMPT_SUBJECTS = BOARD_USER_ID;
    const { providerConnections } = await setupWorker({
      createConnection: vi.fn().mockResolvedValue({
        id: "conn-1",
        provider: "anthropic",
        status: "pending",
        authenticationMethod: "oauth",
      }),
    });
    await plugin.definition.onApiRequest?.(
      apiInput({ body: { provider: "anthropic", companyId: "SPOOFED-company", ownerUserId: "SPOOFED-user" } }),
    );
    expect(providerConnections.createConnection).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      ownerUserId: BOARD_USER_ID,
      provider: "anthropic",
    });
  });

  it("starts an authentication session and returns 202 with the session", async () => {
    const session = sessionDto({ status: "waiting_for_user" });
    const { providerConnections } = await setupWorker({
      startAuthenticationSession: vi.fn().mockResolvedValue({ session, resumed: false }),
    });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "start-provider-auth-session",
        path: "/provider-connections/conn-1/authentication-sessions",
        params: { connectionId: "conn-1" },
      }),
    );
    expect(res?.status).toBe(202);
    expect(res?.body).toEqual(session);
    expect(providerConnections.startAuthenticationSession).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      ownerUserId: BOARD_USER_ID,
      connectionId: "conn-1",
    });
  });

  it("returns 404 when a polled session does not exist", async () => {
    const { providerConnections } = await setupWorker({
      getSession: vi.fn().mockResolvedValue(null),
    });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "get-provider-auth-session",
        method: "GET",
        path: "/provider-connections/conn-1/authentication-sessions/psi-1",
        params: { connectionId: "conn-1", sessionId: "psi-1" },
      }),
    );
    expect(res?.status).toBe(404);
    expect(providerConnections.getSession).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      connectionId: "conn-1",
      sessionId: "psi-1",
    });
  });

  it("returns the polled session when it exists", async () => {
    const session = sessionDto({ status: "succeeded", providerRowId: "row-9" });
    await setupWorker({ getSession: vi.fn().mockResolvedValue(session) });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "get-provider-auth-session",
        method: "GET",
        path: "/provider-connections/conn-1/authentication-sessions/psi-1",
        params: { connectionId: "conn-1", sessionId: "psi-1" },
      }),
    );
    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toEqual(session);
  });

  it("returns the active session (or null) scoped to the actor", async () => {
    const session = sessionDto({ status: "waiting_for_user" });
    const { providerConnections } = await setupWorker({
      getActiveSession: vi.fn().mockResolvedValueOnce(session).mockResolvedValueOnce(null),
    });
    const active = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "get-active-provider-auth-session",
        method: "GET",
        path: "/provider-connections/authentication-sessions/active",
      }),
    );
    expect(active?.body).toEqual(session);
    expect(providerConnections.getActiveSession).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      ownerUserId: BOARD_USER_ID,
    });

    const none = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "get-active-provider-auth-session",
        method: "GET",
        path: "/provider-connections/authentication-sessions/active",
      }),
    );
    expect(none?.body).toBeNull();
  });

  it("cancels idempotently, returning the terminal session state", async () => {
    const cancelled = sessionDto({ status: "cancelled" });
    const { providerConnections } = await setupWorker({
      cancelSession: vi.fn().mockResolvedValue(cancelled),
    });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "cancel-provider-auth-session",
        path: "/provider-connections/conn-1/authentication-sessions/psi-1/cancel",
        params: { connectionId: "conn-1", sessionId: "psi-1" },
      }),
    );
    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toEqual(cancelled);
    expect(providerConnections.cancelSession).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      connectionId: "conn-1",
      sessionId: "psi-1",
    });
  });

  it("preserves an HttpError status/code carried across the RPC bridge in error.data", async () => {
    // Production shape: the bridge flattens the host HttpError into a
    // JsonRpcCallError whose `data` carries {status, code}.
    const bridged = new Error("This connection can no longer be used.") as Error & { data?: unknown };
    bridged.data = { status: 409, code: "CONNECTION_NOT_ACTIVE" };
    process.env.PROXY_PROVIDER_SIGN_IN = "on";
    await setupWorker({ startAuthenticationSession: vi.fn().mockRejectedValue(bridged) });
    const res = await plugin.definition.onApiRequest?.(
      apiInput({
        routeKey: "start-provider-auth-session",
        path: "/provider-connections/conn-1/authentication-sessions",
        params: { connectionId: "conn-1" },
      }),
    );
    expect(res?.status).toBe(409);
    expect(res?.body).toEqual({
      error: "This connection can no longer be used.",
      code: "CONNECTION_NOT_ACTIVE",
    });
  });
});
