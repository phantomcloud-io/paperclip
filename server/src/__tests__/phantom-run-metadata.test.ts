import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agentIntegrationGrants,
  agents,
  authAccounts,
  authUsers,
  companies,
  companyIntegrations,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import type { HydrationGrant, RepositoryDeliverySpec } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  assertNoSecretMaterialInObserveModePayload,
  attachHydrationGrantRunMetadata,
  attachObserveModeRunMetadata,
  detectHydrationGrantSpendFromAdapterResult,
  isHydrationGrantReplaySignal,
  isPhantomAgentAdapter,
  resolveAndAttachHydrationGrantRunMetadata,
  resolveAndAttachRepositoryDeliveryRunMetadata,
  readAttachedRepositoryDeliverySpec,
  PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY,
  PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY,
  PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY,
  PAPERCLIP_PHANTOM_TENANT_ID_CONTEXT_KEY,
} from "../services/phantom-run-metadata.js";
import { PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY } from "../services/phantom-caller-identity.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping phantom run metadata tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("isPhantomAgentAdapter", () => {
  it("matches Phantom Agent facade adapter types", () => {
    expect(isPhantomAgentAdapter("cursor_phantom_agent")).toBe(true);
    expect(isPhantomAgentAdapter("hermes_phantom_agent")).toBe(true);
    expect(isPhantomAgentAdapter("phantom_agent_local")).toBe(true);
    expect(isPhantomAgentAdapter("phantom_runner")).toBe(false);
    expect(isPhantomAgentAdapter("cursor")).toBe(false);
  });
});

describe("attachHydrationGrantRunMetadata", () => {
  function fakeGrant(overrides: Partial<HydrationGrant> = {}): HydrationGrant {
    const now = Date.now();
    return {
      grantId: randomUUID(),
      issuer: "paperclip",
      deviceId: "device-1",
      profileId: "profile-1",
      siteBindingIds: ["binding-a"],
      companyId: randomUUID(),
      projectId: null,
      allowedRuntimeRegion: "us-east-1",
      allowedCapabilities: ["navigate"],
      issuedAt: new Date(now - 60_000).toISOString(),
      notBefore: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
      maxActivations: null,
      policyVersion: 1,
      nonce: "nonce-1",
      signature: "c2lnbmF0dXJl",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
      issuerMac: "test-issuer-mac",
      ...overrides,
    };
  }

  it("attaches the grant onto the outbound context when one is provided", () => {
    const context: Record<string, unknown> = { wakeReason: "browser_takeover_grant_issued" };
    const grant = fakeGrant();

    attachHydrationGrantRunMetadata(context, grant);

    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(grant);
    assertNoSecretMaterialInObserveModePayload(context);
  });

  it("leaves the context key absent when no grant is provided", () => {
    const context: Record<string, unknown> = { wakeReason: "timer" };

    attachHydrationGrantRunMetadata(context, null);
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);

    attachHydrationGrantRunMetadata(context, undefined);
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });

  it("removes a previously attached grant when called again with null (context objects are reused across attach calls)", () => {
    const context: Record<string, unknown> = {};
    attachHydrationGrantRunMetadata(context, fakeGrant());
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(true);

    attachHydrationGrantRunMetadata(context, null);
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });
});

describe("resolveAndAttachHydrationGrantRunMetadata", () => {
  function fakeGrant(overrides: Partial<HydrationGrant> = {}): HydrationGrant {
    const now = Date.now();
    return {
      grantId: randomUUID(),
      issuer: "paperclip",
      deviceId: "device-1",
      profileId: "profile-1",
      siteBindingIds: ["binding-a"],
      companyId: randomUUID(),
      projectId: null,
      allowedRuntimeRegion: "us-east-1",
      allowedCapabilities: ["navigate"],
      issuedAt: new Date(now - 60_000).toISOString(),
      notBefore: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
      maxActivations: null,
      policyVersion: 1,
      nonce: "nonce-1",
      signature: "c2lnbmF0dXJl",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
      issuerMac: "test-issuer-mac",
      ...overrides,
    };
  }

  function stubDbForIssueGrantLookup(
    rows: Array<{
      id: string;
      payload: unknown;
      result: unknown;
      resolvedAt?: Date | null;
      createdAt?: Date;
      status?: string;
    }>,
    options?: {
      priorNestSubmitGrantIds?: Set<string>;
      /**
       * When set, stub returns a still-running row for that grantId (the #215
       * false-positive self-hit). Pass the same id as excludeRunId to prove
       * attach still keeps the wake grant.
       */
      selfRunningGrantWake?: { runId: string; grantId: string };
      pendingTakeoverRows?: Array<{
        id: string;
        payload: unknown;
        createdAt: Date;
      }>;
    },
  ) {
    const priorNest = options?.priorNestSubmitGrantIds ?? new Set<string>();
    const pendingRows = options?.pendingTakeoverRows ?? [];
    const selfRunning = options?.selfRunningGrantWake;

    return {
      select: (projection?: Record<string, unknown>) => {
        const keys = projection ? Object.keys(projection) : [];
        const fromWhereOrderLimit = (limitRows: unknown[]) => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => limitRows,
              }),
              then: (resolve: (value: unknown) => unknown) => resolve([]),
            }),
          }),
        });

        // wasHydrationGrantSubmittedToNest
        if (keys.includes("resultJson") || keys.includes("errorCode")) {
          const rows: Array<Record<string, unknown>> = [];
          if (selfRunning) {
            rows.push({
              id: selfRunning.runId,
              status: "running",
              errorCode: null,
              error: null,
              resultJson: null,
              contextSnapshot: {
                issueId: "ignored",
                hydrationGrant: { grantId: selfRunning.grantId },
                paperclipPhantomHydrationGrant: { grantId: selfRunning.grantId },
              },
            });
          }
          for (const grantId of priorNest) {
            rows.push({
              id: randomUUID(),
              status: "succeeded",
              errorCode: null,
              error: null,
              resultJson: { run_id: randomUUID() },
              contextSnapshot: {
                issueId: "ignored",
                hydrationGrant: { grantId },
                paperclipPhantomHydrationGrant: { grantId },
              },
            });
          }
          return fromWhereOrderLimit(rows);
        }

        // hasNewerPendingBrowserTakeover
        if (keys.includes("createdAt") && !keys.includes("result") && !keys.includes("resolvedAt")) {
          return fromWhereOrderLimit(pendingRows);
        }

        // findAcceptedUnspent / generic interaction lookup
        return fromWhereOrderLimit(
          rows.map((row) => ({
            ...row,
            resolvedAt: row.resolvedAt ?? new Date(Date.now() - 60_000),
            createdAt: row.createdAt ?? new Date(Date.now() - 60_000),
          })),
        );
      },
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: rows[0]?.id ?? randomUUID() }],
          }),
        }),
      }),
    } as never;
  }

  it("attaches a grant already present on the wake context bag", async () => {
    const grant = fakeGrant();
    const context: Record<string, unknown> = {
      wakeReason: "browser_takeover_grant_issued",
      hydrationGrant: grant,
    };
    // db unused when grant is on context without issueId
    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([]),
      context,
    );
    expect(attached).toEqual(grant);
    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(grant);
    assertNoSecretMaterialInObserveModePayload(context);
  });

  it("promotes issue_commented wakeReason when grant is already on the wake bag", async () => {
    const grant = fakeGrant();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      hydrationGrant: grant,
    };
    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([]),
      context,
    );
    expect(attached).toEqual(grant);
    expect(context.wakeReason).toBe("browser_takeover_grant_issued");
    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(grant);
  });

  it("attaches accepted unspent issue grant on issue_commented resume without wake grant", async () => {
    const grant = fakeGrant({ host: "drive.google.com" });
    const interactionId = randomUUID();
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      issueId,
      wakeCommentId: randomUUID(),
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([
        {
          id: interactionId,
          payload: { actionType: "browser_takeover", version: 1 },
          result: { version: 1, outcome: "accepted", hydrationGrant: grant },
        },
      ]),
      context,
    );

    expect(attached).toEqual(grant);
    expect(context.hydrationGrant).toEqual(grant);
    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(grant);
    expect(context.wakeReason).toBe("browser_takeover_grant_issued");
    expect(context.interactionId).toBe(interactionId);
    assertNoSecretMaterialInObserveModePayload(context);
  });

  it("does not reattach a grant marked locally spent (Nest admit)", async () => {
    const grant = fakeGrant();
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      issueId,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([
        {
          id: randomUUID(),
          payload: { actionType: "browser_takeover", version: 1 },
          result: {
            version: 1,
            outcome: "accepted",
            hydrationGrant: grant,
            hydrationGrantSpend: {
              status: "spent",
              at: new Date().toISOString(),
              reason: "nest_admit",
            },
          },
        },
      ]),
      context,
    );

    expect(attached).toBeNull();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
    expect(context.wakeReason).toBe("issue_commented");
  });

  it("does not reattach a grant Nest already admitted on a prior run (legacy heal)", async () => {
    const grant = fakeGrant();
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      issueId,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup(
        [
          {
            id: randomUUID(),
            payload: { actionType: "browser_takeover", version: 1 },
            result: { version: 1, outcome: "accepted", hydrationGrant: grant },
          },
        ],
        { priorNestSubmitGrantIds: new Set([grant.grantId]) },
      ),
      context,
    );

    expect(attached).toBeNull();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });

  it("strips a spent grant from the wake bag when Nest already admitted it", async () => {
    const grant = fakeGrant();
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      issueId,
      hydrationGrant: grant,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([], { priorNestSubmitGrantIds: new Set([grant.grantId]) }),
      context,
    );

    expect(attached).toBeNull();
    expect(context.hydrationGrant).toBeUndefined();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });

  it("keeps Accept wake grant when the only running row is this attach run (VAN-58 NO_SPEND)", async () => {
    const grant = fakeGrant({ allowedCapabilities: ["navigate"] });
    const issueId = randomUUID();
    const currentRunId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "browser_takeover_grant_issued",
      issueId,
      interactionId: randomUUID(),
      hydrationGrant: grant,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([], {
        selfRunningGrantWake: { runId: currentRunId, grantId: grant.grantId },
      }),
      context,
      { excludeRunId: currentRunId },
    );

    expect(attached).toEqual(grant);
    expect(context.hydrationGrant).toEqual(grant);
    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(grant);
    expect(context.wakeReason).toBe("browser_takeover_grant_issued");
  });

  it("still clears when a different running grant wake already submitted to Nest", async () => {
    const grant = fakeGrant({ allowedCapabilities: ["navigate"] });
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "browser_takeover_grant_issued",
      issueId,
      hydrationGrant: grant,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([], {
        selfRunningGrantWake: { runId: randomUUID(), grantId: grant.grantId },
      }),
      context,
      { excludeRunId: randomUUID() },
    );

    expect(attached).toBeNull();
    expect(context.hydrationGrant).toBeUndefined();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });

  it("skips empty-caps wake grant and attaches a later navigate grant (VAN-58 Gate C)", async () => {
    const emptyGrant = fakeGrant({ allowedCapabilities: [] });
    const navigateGrant = fakeGrant({
      allowedCapabilities: ["navigate"],
      host: "drive.google.com",
    });
    const emptyInteractionId = randomUUID();
    const navigateInteractionId = randomUUID();
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "browser_takeover_grant_issued",
      issueId,
      interactionId: emptyInteractionId,
      hydrationGrant: emptyGrant,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([
        {
          id: navigateInteractionId,
          resolvedAt: new Date("2026-08-04T19:00:00.000Z"),
          payload: { actionType: "browser_takeover", version: 1 },
          result: { version: 1, outcome: "accepted", hydrationGrant: navigateGrant },
        },
        {
          id: emptyInteractionId,
          resolvedAt: new Date("2026-08-04T04:00:00.000Z"),
          payload: { actionType: "browser_takeover", version: 1 },
          result: { version: 1, outcome: "accepted", hydrationGrant: emptyGrant },
        },
      ]),
      context,
    );

    expect(attached).toEqual(navigateGrant);
    expect(context.interactionId).toBe(navigateInteractionId);
    expect(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]).toEqual(navigateGrant);
  });

  it("detects Nest REPLAYED and admit spend from adapter results", () => {
    expect(
      isHydrationGrantReplaySignal({
        errorCode: "phantom_request_failed",
        errorMessage: "HydrationGrant already spent or nonce reused",
        resultJson: { code: "HYDRATION_GRANT_REPLAYED" },
      }),
    ).toBe(true);
    expect(
      detectHydrationGrantSpendFromAdapterResult({
        resultJson: { run_id: "run-abc" },
      }),
    ).toEqual({ reason: "nest_admit", nestRunId: "run-abc" });
    expect(
      detectHydrationGrantSpendFromAdapterResult({
        errorCode: "phantom_auth_missing",
        errorMessage: "missing auth",
      }),
    ).toBeNull();
  });

  it("skips expired issue grants on comment resume", async () => {
    const expired = fakeGrant({
      expiresAt: "2020-01-01T00:00:00.000Z",
      notBefore: "2019-01-01T00:00:00.000Z",
    });
    const issueId = randomUUID();
    const context: Record<string, unknown> = {
      wakeReason: "issue_commented",
      issueId,
    };

    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([
        {
          id: randomUUID(),
          payload: { actionType: "browser_takeover", version: 1 },
          result: { version: 1, outcome: "accepted", hydrationGrant: expired },
        },
      ]),
      context,
    );

    expect(attached).toBeNull();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
    expect(context.wakeReason).toBe("issue_commented");
  });

  it("leaves grant absent when wake has no interaction or grant", async () => {
    const context: Record<string, unknown> = { wakeReason: "timer" };
    const attached = await resolveAndAttachHydrationGrantRunMetadata(
      stubDbForIssueGrantLookup([]),
      context,
    );
    expect(attached).toBeNull();
    expect(PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY in context).toBe(false);
  });
});

describe("resolveAndAttachRepositoryDeliveryRunMetadata", () => {
  function fakeSpec(overrides: Partial<RepositoryDeliverySpec> = {}): RepositoryDeliverySpec {
    return {
      version: 1,
      companyId: randomUUID(),
      projectId: randomUUID(),
      issueId: randomUUID(),
      repos: [
        {
          name: "webapp",
          url: "https://github.com/PhantomOrganization/webapp",
          requestedRef: "main",
          commit: "a".repeat(40),
          credentialRef: {
            provider: "github",
            integrationId: randomUUID(),
            kind: "github_app_installation",
            externalRef: "987654",
            purpose: "git",
          },
          workspaceSubdir: "webapp",
        },
      ],
      ...overrides,
    };
  }

  it("attaches a valid spec onto the run-task context without secret material", () => {
    const context: Record<string, unknown> = { wakeReason: "issue_assigned" };
    const spec = fakeSpec();

    const attached = resolveAndAttachRepositoryDeliveryRunMetadata(context, spec);

    expect(attached).toEqual(spec);
    expect(context[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY]).toEqual(spec);
    expect(readAttachedRepositoryDeliverySpec(context)).toEqual(spec);
    assertNoSecretMaterialInObserveModePayload(context);
  });

  it("clears the key when passed null/undefined", () => {
    const context: Record<string, unknown> = {};
    resolveAndAttachRepositoryDeliveryRunMetadata(context, fakeSpec());
    expect(PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY in context).toBe(true);

    resolveAndAttachRepositoryDeliveryRunMetadata(context, null);
    expect(PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY in context).toBe(false);
    expect(readAttachedRepositoryDeliverySpec(context)).toBeNull();
  });

  it("does not attach an invalid spec (empty repos)", () => {
    const context: Record<string, unknown> = {};
    const attached = resolveAndAttachRepositoryDeliveryRunMetadata(context, fakeSpec({ repos: [] }));
    expect(attached).toBeNull();
    expect(PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY in context).toBe(false);
  });
});

describe("detectHydrationGrantSpendFromAdapterResult", () => {
  it("maps REPLAYED payload to nest_replayed", () => {
    expect(
      detectHydrationGrantSpendFromAdapterResult({
        errorCode: "phantom_request_failed",
        errorMessage: "HydrationGrant already spent or nonce reused",
        resultJson: { code: "HYDRATION_GRANT_REPLAYED", message: "already spent" },
      }),
    ).toEqual({ reason: "nest_replayed", nestRunId: null });
  });
});

describeEmbeddedPostgres("attachObserveModeRunMetadata", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const originalDeploymentMode = process.env.PAPERCLIP_DEPLOYMENT_MODE;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("phantom-run-metadata");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterEach(async () => {
    await db.delete(agentIntegrationGrants);
    await db.delete(companyIntegrations);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(authAccounts);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (originalDeploymentMode === undefined) delete process.env.PAPERCLIP_DEPLOYMENT_MODE;
    else process.env.PAPERCLIP_DEPLOYMENT_MODE = originalDeploymentMode;
    if (stopDb) await stopDb();
  });

  beforeEach(() => {
    process.env.PAPERCLIP_DEPLOYMENT_MODE = "authenticated";
  });

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({
      id,
      name: "Observe Co",
      status: "active",
      issuePrefix: `O${id.replace(/-/g, "").slice(0, 7)}`.toUpperCase(),
    });
    return id;
  }

  async function seedAgent(companyId: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: "Phantom QA",
      role: "engineer",
      status: "idle",
      adapterType: "cursor_phantom_agent",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  async function seedUserWithGoogle() {
    const userId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Board User",
      email: `board-${userId.slice(0, 8)}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(authAccounts).values({
      id: randomUUID(),
      accountId: `google-sub-${userId.slice(0, 8)}`,
      providerId: "google",
      userId,
      createdAt: now,
      updatedAt: now,
    });
    return userId;
  }

  it("attaches tenantId, identity, and credentialRefs without secret material", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const userId = await seedUserWithGoogle();

    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Observe run",
      status: "todo",
      priority: "medium",
      identifier: "OBS-1",
      issueNumber: 1,
    });

    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      body: "please run",
      authorUserId: userId,
    });

    const integrationId = randomUUID();
    await db.insert(companyIntegrations).values({
      id: integrationId,
      companyId,
      provider: "github",
      status: "connected",
      externalRef: "987654",
      secretId: null,
      config: { phase: "connected" },
    });

    const context: Record<string, unknown> = {
      issueId,
      wakeCommentId: commentId,
      wakeReason: "issue_commented",
    };

    const attachment = await attachObserveModeRunMetadata(db, context, {
      companyId,
      agentId,
    });

    expect(attachment.tenantId).toBe(companyId);
    expect(attachment.identity).toMatchObject({
      provider: "google",
      tenantId: "example.com",
      email: expect.stringContaining("@example.com"),
    });
    expect(attachment.credentialRefs).toEqual([
      {
        provider: "github",
        integrationId,
        kind: "github_app_installation",
        externalRef: "987654",
        purpose: "git",
      },
      {
        provider: "github",
        integrationId,
        kind: "github_app_installation",
        externalRef: "987654",
        purpose: "actions",
        requestedAccess: "read",
      },
    ]);
    expect(attachment.credentialRefs[0]?.requestedAccess).toBeUndefined();

    expect(context[PAPERCLIP_PHANTOM_TENANT_ID_CONTEXT_KEY]).toBe(companyId);
    expect(context[PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY]).toMatchObject({
      provider: "google",
    });
    expect(context[PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY]).toEqual(attachment.credentialRefs);

    assertNoSecretMaterialInObserveModePayload(attachment);
    assertNoSecretMaterialInObserveModePayload(context);
  });

  it("emits empty credentialRefs when company has no connected integrations", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);

    const context: Record<string, unknown> = { wakeReason: "timer" };
    const attachment = await attachObserveModeRunMetadata(db, context, {
      companyId,
      agentId,
    });

    expect(attachment.identity).toBeNull();
    expect(attachment.credentialRefs).toEqual([]);
    expect(context[PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY]).toEqual([]);
  });

  it("omits credentialRefs for integrations with an explicit deny grant", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const integrationId = randomUUID();
    await db.insert(companyIntegrations).values({
      id: integrationId,
      companyId,
      provider: "github",
      status: "connected",
      externalRef: "111",
      secretId: null,
      config: { phase: "connected" },
    });
    await db.insert(agentIntegrationGrants).values({
      id: randomUUID(),
      agentId,
      companyIntegrationId: integrationId,
      allowed: false,
    });

    const attachment = await attachObserveModeRunMetadata(db, { wakeReason: "timer" }, {
      companyId,
      agentId,
    });

    expect(attachment.credentialRefs).toEqual([]);
  });

  it("attaches PAT credentialRefs in local_trusted deployment mode", async () => {
    process.env.PAPERCLIP_DEPLOYMENT_MODE = "local_trusted";
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const integrationId = randomUUID();
    await db.insert(companyIntegrations).values({
      id: integrationId,
      companyId,
      provider: "github",
      status: "connected",
      externalRef: "local-pat",
      secretId: null,
      config: { phase: "connected", flow: "pat" },
    });

    const context: Record<string, unknown> = { wakeReason: "timer" };
    const attachment = await attachObserveModeRunMetadata(db, context, {
      companyId,
      agentId,
    });

    expect(attachment.credentialRefs).toEqual([
      {
        provider: "github",
        integrationId,
        kind: "github_personal_access_token",
        externalRef: "local-pat",
        purpose: "git",
      },
    ]);
    expect(context[PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY]).toEqual(attachment.credentialRefs);
  });
});
