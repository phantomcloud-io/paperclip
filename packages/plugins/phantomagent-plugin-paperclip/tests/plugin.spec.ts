import { generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginManifestV1Schema, type Agent, type Issue, type Project } from "@paperclipai/shared";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import {
  canonicalizeHydrationGrantRequest,
  computeIssuerMac,
  PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV,
  PAPERCLIP_HYDRATION_GRANT_HMAC_ENV,
  type HydrationGrant,
  type HydrationGrantRequest,
} from "../src/hydration-grant.js";

const TEST_HYDRATION_GRANT_HMAC_KEY = "test-paperclip-hydration-grant-hmac-key";
const TEST_APPLICATION_CLIENT_ID = "app-client";
const TEST_BROWSER_RUNTIME_ID = "runtime-1";

function generateDeviceKeypair() {
  return generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function signGrantRequest(request: HydrationGrantRequest, privateKeyPem: string): string {
  return cryptoSign("sha256", Buffer.from(canonicalizeHydrationGrantRequest(request), "utf8"), privateKeyPem).toString("base64");
}

const BOARD_USER_ID = "board-user-1";

function issue(input: Partial<Issue> & Pick<Issue, "id" | "companyId" | "title">): Issue {
  const now = new Date();
  const { id, companyId, title, ...rest } = input;
  return {
    id,
    companyId,
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title,
    description: null,
    status: "todo",
    priority: "medium",
    workMode: "standard",
    assigneeAgentId: null,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: null,
    responsibleUserId: null,
    issueNumber: null,
    identifier: "T-1",
    originKind: "manual",
    originId: null,
    originRunId: null,
    originFingerprint: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
  } as Issue;
}

function projectFixture(input: Partial<Project> & Pick<Project, "id" | "companyId" | "name">): Project {
  const now = new Date();
  const { id, companyId, name, ...rest } = input;
  return {
    id,
    companyId,
    name,
    urlKey: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    goalId: null,
    goalIds: [],
    goals: [],
    description: null,
    status: "active",
    leadAgentId: null,
    targetDate: null,
    color: null,
    icon: null,
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "",
      effectiveLocalFolder: "",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
  } as Project;
}

function agentFixture(input: Partial<Agent> & Pick<Agent, "id" | "companyId" | "name">): Agent {
  const now = new Date();
  const { id, companyId, name, ...rest } = input;
  return {
    id,
    companyId,
    name,
    urlKey: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    role: "engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
  } as Agent;
}

function apiActor(userId: string) {
  return {
    actorType: "user" as const,
    actorId: userId,
    userId,
    agentId: null,
    runId: null,
  };
}

describe("phantomagent.plugin-paperclip", () => {
  it("declares a board-only approvals, device, and preferences API with no core REST routes", () => {
    expect(pluginManifestV1Schema.parse(manifest)).toMatchObject({
      id: "phantomagent.plugin-paperclip",
      capabilities: expect.arrayContaining([
        "companies.bootstrap",
        "companies.read",
        "companies.update",
        "webhooks.receive",
        "http.outbound",
      ]),
      webhooks: expect.arrayContaining([
        expect.objectContaining({ endpointKey: "stripe" }),
      ]),
      apiRoutes: expect.arrayContaining([
        expect.objectContaining({
          routeKey: "bootstrap-company",
          method: "POST",
          path: "/companies/bootstrap",
          auth: "board",
        }),
        expect.objectContaining({ routeKey: "list-approvals", auth: "proxy" }),
        expect.objectContaining({ routeKey: "accept-approval", auth: "proxy" }),
        expect.objectContaining({ routeKey: "reject-approval", auth: "proxy" }),
        expect.objectContaining({ routeKey: "respond-approval", auth: "proxy" }),
        expect.objectContaining({ routeKey: "billing-change-plan", path: "/billing/change-plan", auth: "proxy" }),
        expect.objectContaining({ routeKey: "billing-status", path: "/billing/status", auth: "proxy" }),
      ]),
    });
    for (const route of manifest.apiRoutes ?? []) {
      if (route.routeKey === "bootstrap-company") {
        expect(route.auth).toBe("board");
      } else {
        expect(route.auth).toBe("proxy");
      }
    }
    const bootstrap = (manifest.apiRoutes ?? []).find((route) => route.routeKey === "bootstrap-company");
    expect(bootstrap?.companyResolution).toBeUndefined();
  });

  describe("bootstrap-company", () => {
    it("creates a company, maps subject→companyId, and is idempotent for the same subject", async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);

      const first = await plugin.definition.onApiRequest?.({
        routeKey: "bootstrap-company",
        method: "POST",
        path: "/companies/bootstrap",
        params: {},
        query: {},
        body: {
          subjectId: "google:user-1",
          displayName: "Ben's Company",
          subscriptionTier: "trial",
        },
        actor: apiActor(BOARD_USER_ID),
        companyId: "",
        headers: {},
      });

      expect(first?.status ?? 200).toBe(201);
      const firstBody = first?.body as {
        companyId: string;
        subjectId: string;
        principalId: string;
        isNewCompany: boolean;
        companyBudgetMonthlyCents: number;
      };
      expect(firstBody.subjectId).toBe("google:user-1");
      expect(firstBody.principalId).toBe(BOARD_USER_ID);
      expect(firstBody.isNewCompany).toBe(true);
      expect(firstBody.companyId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(firstBody.companyBudgetMonthlyCents).toBe(500);

      const second = await plugin.definition.onApiRequest?.({
        routeKey: "bootstrap-company",
        method: "POST",
        path: "/companies/bootstrap",
        params: {},
        query: {},
        body: {
          subjectId: "google:user-1",
          displayName: "Should Not Recreate",
          subscriptionTier: "power",
        },
        actor: apiActor(BOARD_USER_ID),
        companyId: "",
        headers: {},
      });

      expect(second?.status ?? 200).toBe(200);
      const secondBody = second?.body as {
        companyId: string;
        isNewCompany: boolean;
        companyBudgetMonthlyCents: number;
      };
      expect(secondBody.companyId).toBe(firstBody.companyId);
      expect(secondBody.isNewCompany).toBe(false);
      expect(secondBody.companyBudgetMonthlyCents).toBe(500);
    });

    it("heals identity map to the oldest owned company when map points at a sibling", async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);

      const olderCreatedAt = new Date("2026-07-28T15:22:00.000Z");
      const newerCreatedAt = new Date("2026-07-29T18:10:00.000Z");
      const olderCompanyId = randomUUID();
      const newerCompanyId = randomUUID();
      harness.seed({
        companies: [
          {
            id: olderCompanyId,
            name: "Ben's Company",
            description: null,
            status: "active",
            pauseReason: null,
            pausedAt: null,
            issuePrefix: "BENA",
            issueCounter: 40,
            budgetMonthlyCents: 0,
            spentMonthlyCents: 0,
            attachmentMaxBytes: 0,
            defaultResponsibleUserId: BOARD_USER_ID,
            requireBoardApprovalForNewAgents: false,
            feedbackDataSharingEnabled: false,
            feedbackDataSharingConsentAt: null,
            feedbackDataSharingConsentByUserId: null,
            feedbackDataSharingTermsVersion: null,
            brandColor: null,
            logoAssetId: null,
            logoUrl: null,
            preferredDefaultProvider: "openai",
            preferredDefaultModel: "gpt-4o",
            createdAt: olderCreatedAt,
            updatedAt: olderCreatedAt,
          },
          {
            id: newerCompanyId,
            name: "Ben's Company",
            description: null,
            status: "active",
            pauseReason: null,
            pausedAt: null,
            issuePrefix: "BENAA",
            issueCounter: 0,
            budgetMonthlyCents: 0,
            spentMonthlyCents: 0,
            attachmentMaxBytes: 0,
            defaultResponsibleUserId: BOARD_USER_ID,
            requireBoardApprovalForNewAgents: false,
            feedbackDataSharingEnabled: false,
            feedbackDataSharingConsentAt: null,
            feedbackDataSharingConsentByUserId: null,
            feedbackDataSharingTermsVersion: null,
            brandColor: null,
            logoAssetId: null,
            logoUrl: null,
            preferredDefaultProvider: "openai",
            preferredDefaultModel: "gpt-4o",
            createdAt: newerCreatedAt,
            updatedAt: newerCreatedAt,
          },
        ],
      });

      await harness.ctx.state.set(
        { scopeKind: "instance", namespace: "proxy.identity", stateKey: "companyMap" },
        {
          "google:board-user-1": {
            subjectId: "google:board-user-1",
            companyId: newerCompanyId,
            principalId: BOARD_USER_ID,
            displayName: "Ben's Company",
            createdAt: newerCreatedAt.toISOString(),
            subscriptionTier: "power",
            companyBudgetMonthlyCents: 0,
            aiMonthlyLimitUsd: null,
          },
        },
      );

      const healed = await plugin.definition.onApiRequest?.({
        routeKey: "bootstrap-company",
        method: "POST",
        path: "/companies/bootstrap",
        params: {},
        query: {},
        body: {
          subjectId: "google:board-user-1",
          displayName: "Should Not Matter",
          subscriptionTier: "power",
        },
        actor: apiActor(BOARD_USER_ID),
        companyId: "",
        headers: {},
      });

      const body = healed?.body as { companyId: string; isNewCompany: boolean };
      expect(body.companyId).toBe(olderCompanyId);
      expect(body.isNewCompany).toBe(false);

      const map = await harness.ctx.state.get({
        scopeKind: "instance",
        namespace: "proxy.identity",
        stateKey: "companyMap",
      }) as Record<string, { companyId: string }>;
      expect(map["google:board-user-1"]?.companyId).toBe(olderCompanyId);
    });

    it("rejects bootstrap without a board user or subjectId", async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);

      await expect(
        plugin.definition.onApiRequest?.({
          routeKey: "bootstrap-company",
          method: "POST",
          path: "/companies/bootstrap",
          params: {},
          query: {},
          body: { subjectId: "google:x", displayName: "X" },
          actor: {
            actorType: "agent",
            actorId: "agent-1",
            userId: null,
            agentId: "agent-1",
            runId: null,
          },
          companyId: "",
          headers: {},
        }),
      ).rejects.toThrow(/board user/i);

      const missingSubject = await plugin.definition.onApiRequest?.({
        routeKey: "bootstrap-company",
        method: "POST",
        path: "/companies/bootstrap",
        params: {},
        query: {},
        body: { displayName: "No Subject" },
        actor: apiActor(BOARD_USER_ID),
        companyId: "",
        headers: {},
      });
      expect(missingSubject?.status).toBe(400);
    });
  });

  it("lists only pending interactions assigned to the requesting board user, and accepting one wakes the assignee through the existing continuation path", async () => {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    // Seeding pending interactions here stands in for another agent/plugin
    // creating them (this plugin never declares issue.interactions.create
    // in its real manifest, only .read and .resolve).
    const harness = createTestHarness({
      manifest,
      capabilities: [...manifest.capabilities, "issue.interactions.create"],
    });
    harness.seed({
      issues: [
        issue({ id: issueId, companyId, title: "Deploy approval", assigneeUserId: BOARD_USER_ID }),
        issue({ id: otherIssueId, companyId, title: "Someone else's issue", assigneeUserId: "another-user" }),
      ],
    });
    await plugin.definition.setup(harness.ctx);

    const mine = await harness.ctx.issues.createInteraction(
      issueId,
      {
        kind: "request_confirmation",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Ship it?" },
      },
      companyId,
    );
    await harness.ctx.issues.createInteraction(
      otherIssueId,
      {
        kind: "request_confirmation",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Not yours" },
      },
      companyId,
    );

    const listed = await plugin.definition.onApiRequest?.({
      routeKey: "list-approvals",
      method: "GET",
      path: "/approvals",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(listed?.body).toEqual([
      expect.objectContaining({ id: mine.id, issueId, notificationCategory: "action_confirmation" }),
    ]);

    const accepted = await plugin.definition.onApiRequest?.({
      routeKey: "accept-approval",
      method: "POST",
      path: `/approvals/${mine.id}/accept`,
      params: { interactionId: mine.id },
      query: {},
      body: { issueId, companyId },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(accepted?.body).toMatchObject({ status: "accepted" });

    const afterAccept = await plugin.definition.onApiRequest?.({
      routeKey: "list-approvals",
      method: "GET",
      path: "/approvals",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(afterAccept?.body).toEqual([]);
  });

  it("registers, lists implicitly via preferences, and unregisters a device, and round-trips notification preferences, all scoped per board user", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const registered = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "device-1", expoPushToken: "ExponentPushToken[abc]", platform: "ios" },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(registered).toMatchObject({
      status: 201,
      body: expect.objectContaining({ deviceId: "device-1", platform: "ios", enabled: true }),
    });

    const defaults = await plugin.definition.onApiRequest?.({
      routeKey: "get-notification-preferences",
      method: "GET",
      path: "/notification-preferences",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(defaults?.body).toEqual({
      info_needed: true,
      proposed_work: true,
      work_ready: true,
      action_confirmation: true,
      security_sensitive: true,
    });

    const updated = await plugin.definition.onApiRequest?.({
      routeKey: "update-notification-preferences",
      method: "PATCH",
      path: "/notification-preferences",
      params: {},
      query: {},
      body: { companyId, proposed_work: false },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(updated?.body).toEqual({
      info_needed: true,
      proposed_work: false,
      work_ready: true,
      action_confirmation: true,
      security_sensitive: true,
    });

    const unregistered = await plugin.definition.onApiRequest?.({
      routeKey: "unregister-device",
      method: "DELETE",
      path: "/devices/device-1",
      params: { deviceId: "device-1" },
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(unregistered?.status).toBe(204);
  });

  it("lists company activity log entries newest-first, scoped to companyId", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    await harness.ctx.activity.log({ companyId, message: "issue.handoff.succeeded", entityType: "issue", entityId: "issue-1" });
    await harness.ctx.activity.log({ companyId, message: "issue.handoff.succeeded", entityType: "issue", entityId: "issue-2" });

    const listed = await plugin.definition.onApiRequest?.({
      routeKey: "list-activity",
      method: "GET",
      path: "/activity",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });

    expect(listed?.status ?? 200).toBe(200);
    const entries = listed?.body as Array<{ entityId: string; action: string }>;
    expect(entries).toHaveLength(2);
    expect(entries[0]?.entityId).toBe("issue-2");
    expect(entries[1]?.entityId).toBe("issue-1");
    expect(entries.every((entry) => entry.action === "issue.handoff.succeeded")).toBe(true);
  });

  it("groups agents by project, derived from issue assignees, excluding agents assigned in other projects", async () => {
    const companyId = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const agentAlice = randomUUID();
    const agentBob = randomUUID();
    const harness = createTestHarness({ manifest });
    harness.seed({
      projects: [
        projectFixture({ id: projectA, companyId, name: "NY Trip" }),
        projectFixture({ id: projectB, companyId, name: "Weekly Digest" }),
      ],
      agents: [
        agentFixture({ id: agentAlice, companyId, name: "Alice", role: "engineer", status: "running" }),
        agentFixture({ id: agentBob, companyId, name: "Bob", role: "researcher", status: "idle" }),
      ],
      issues: [
        issue({ id: randomUUID(), companyId, title: "Book flights", projectId: projectA, assigneeAgentId: agentAlice }),
        issue({ id: randomUUID(), companyId, title: "Book hotel", projectId: projectA, assigneeAgentId: agentAlice }),
        issue({ id: randomUUID(), companyId, title: "Send digest", projectId: projectB, assigneeAgentId: agentBob }),
        issue({ id: randomUUID(), companyId, title: "Unassigned task", projectId: projectA, assigneeAgentId: null }),
      ],
    });
    await plugin.definition.setup(harness.ctx);

    const listed = await plugin.definition.onApiRequest?.({
      routeKey: "list-organization",
      method: "GET",
      path: "/organization",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });

    const groups = listed?.body as Array<{ projectId: string; projectName: string; agents: Array<{ id: string; name: string }> }>;
    expect(groups).toHaveLength(2);

    const nyTrip = groups.find((g) => g.projectId === projectA);
    expect(nyTrip?.agents.map((a) => a.id)).toEqual([agentAlice]);

    const weeklyDigest = groups.find((g) => g.projectId === projectB);
    expect(weeklyDigest?.agents.map((a) => a.id)).toEqual([agentBob]);
  });

  it("lists only the calling user's own devices, with signing-key and revocation status, never the raw public key", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "my-phone",
        expoPushToken: "ExponentPushToken[mine]",
        platform: "ios",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
        keyAlgorithm: "P-256",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "someone-elses-phone", expoPushToken: "ExponentPushToken[theirs]", platform: "android" },
      actor: apiActor("a-different-board-user"),
      companyId,
      headers: {},
    });

    const listed = await plugin.definition.onApiRequest?.({
      routeKey: "list-devices",
      method: "GET",
      path: "/devices",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });

    expect(listed?.body).toEqual([
      expect.objectContaining({
        deviceId: "my-phone",
        platform: "ios",
        hasSigningKey: true,
        revoked: false,
        revokedAt: null,
      }),
    ]);
    // Never the other user's device, and never the raw PEM even for our own.
    expect(JSON.stringify(listed?.body)).not.toContain("someone-elses-phone");
    expect(JSON.stringify(listed?.body)).not.toContain("BEGIN PUBLIC KEY");

    await plugin.definition.onApiRequest?.({
      routeKey: "report-lost-device",
      method: "POST",
      path: "/devices/my-phone/report-lost",
      params: { deviceId: "my-phone" },
      query: {},
      body: { companyId },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });

    const afterReport = await plugin.definition.onApiRequest?.({
      routeKey: "list-devices",
      method: "GET",
      path: "/devices",
      params: {},
      query: { companyId },
      body: null,
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(afterReport?.body).toEqual([
      expect.objectContaining({ deviceId: "my-phone", revoked: true }),
    ]);
  });

  it("persists a registered signing public key across a token-refresh re-registration", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const registered = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-2",
        expoPushToken: "ExponentPushToken[first]",
        platform: "ios",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
        keyAlgorithm: "P-256",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(registered?.body).toMatchObject({
      publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
      keyAlgorithm: "P-256",
    });

    // Re-register with only the push token refreshed (as would happen on
    // normal app-open token rotation) -- the signing key must not be wiped.
    const refreshed = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-2",
        expoPushToken: "ExponentPushToken[second]",
        platform: "ios",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(refreshed?.body).toMatchObject({
      expoPushToken: "ExponentPushToken[second]",
      publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
      keyAlgorithm: "P-256",
    });
  });

  it("rejects an unrecognized keyAlgorithm and a publicKeyPem submitted without one", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const badAlgorithm = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-3",
        expoPushToken: "ExponentPushToken[abc]",
        platform: "ios",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
        keyAlgorithm: "ed25519",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(badAlgorithm?.status).toBe(400);

    const missingAlgorithm = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-3",
        expoPushToken: "ExponentPushToken[abc]",
        platform: "ios",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(missingAlgorithm?.status).toBe(400);

    const algorithmWithoutKey = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-3",
        expoPushToken: "ExponentPushToken[abc]",
        platform: "ios",
        keyAlgorithm: "P-256",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(algorithmWithoutKey?.status).toBe(400);
  });

  it("rejects a second user registering a deviceId already claimed by another user", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const firstRegistration = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "shared-device-id", expoPushToken: "ExponentPushToken[owner]", platform: "ios" },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(firstRegistration?.status).toBe(201);

    const claimAttempt = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "shared-device-id", expoPushToken: "ExponentPushToken[attacker]", platform: "android" },
      actor: apiActor("a-different-board-user"),
      companyId,
      headers: {},
    });
    expect(claimAttempt?.status).toBe(409);

    // The original owner re-registering the same deviceId (routine refresh) must still work.
    const ownerRefresh = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "shared-device-id", expoPushToken: "ExponentPushToken[owner-refreshed]", platform: "ios" },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(ownerRefresh?.status).toBe(201);
  });

  it("reports a device lost, independent of the device-array record, and rejects revoking someone else's device", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: {
        companyId,
        deviceId: "device-lost",
        expoPushToken: "ExponentPushToken[abc]",
        platform: "ios",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
        keyAlgorithm: "P-256",
      },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });

    const reported = await plugin.definition.onApiRequest?.({
      routeKey: "report-lost-device",
      method: "POST",
      path: "/devices/device-lost/report-lost",
      params: { deviceId: "device-lost" },
      query: {},
      body: { companyId },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(reported).toMatchObject({
      body: { deviceId: "device-lost", revoked: true, reportedByUserId: BOARD_USER_ID },
    });

    // Revocation lives in its own namespace, keyed by deviceId -- confirm the
    // device-array record (keyed by userId) is untouched: a routine
    // re-registration still preserves the previously-registered key exactly
    // as P2 already proved, showing the two writes never contended.
    const stillIntact = await plugin.definition.onApiRequest?.({
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      params: {},
      query: {},
      body: { companyId, deviceId: "device-lost", expoPushToken: "ExponentPushToken[refreshed]", platform: "ios" },
      actor: apiActor(BOARD_USER_ID),
      companyId,
      headers: {},
    });
    expect(stillIntact?.body).toMatchObject({
      publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMFk...\n-----END PUBLIC KEY-----",
      keyAlgorithm: "P-256",
    });

    const revokingSomeoneElses = await plugin.definition.onApiRequest?.({
      routeKey: "report-lost-device",
      method: "POST",
      path: "/devices/device-lost/report-lost",
      params: { deviceId: "device-lost" },
      query: {},
      body: { companyId },
      actor: apiActor("a-different-board-user"),
      companyId,
      headers: {},
    });
    expect(revokingSomeoneElses?.status).toBe(404);
  });

  describe("respond-with-grant", () => {
    beforeEach(() => {
      process.env[PAPERCLIP_HYDRATION_GRANT_HMAC_ENV] = TEST_HYDRATION_GRANT_HMAC_KEY;
    });
    afterEach(() => {
      delete process.env[PAPERCLIP_HYDRATION_GRANT_HMAC_ENV];
    });

    async function setupGrantScenario(
      payloadOverrides: Record<string, unknown> = {},
      options: { applicationClientId?: string | null } = {},
    ) {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const config =
        options.applicationClientId === null
          ? {}
          : {
              applicationClientId: options.applicationClientId ?? TEST_APPLICATION_CLIENT_ID,
              phantomApiUrl: "https://api.example.test",
              applicationClientSecret: "secret",
            };
      const harness = createTestHarness({
        manifest,
        capabilities: [...manifest.capabilities, "issue.interactions.create"],
        config,
      });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Browser takeover needed", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);

      const interaction = await harness.ctx.issues.createInteraction(
        issueId,
        {
          kind: "request_confirmation",
          continuationPolicy: "none",
          payload: {
            version: 1,
            prompt: "Authorize a delegated browser session?",
            actionType: "browser_takeover",
            hydrationReason: "REAUTHENTICATION_REQUIRED",
            riskTier: "medium",
            profileId: "profile-1",
            siteBindingIds: ["binding-a", "binding-b"],
            allowedRuntimeRegion: "us-east-1",
            allowedCapabilities: ["navigate", "fill_form"],
            ...payloadOverrides,
          },
        },
        companyId,
      );

      const { publicKey, privateKey } = generateDeviceKeypair();
      await plugin.definition.onApiRequest?.({
        routeKey: "register-device",
        method: "POST",
        path: "/devices",
        params: {},
        query: {},
        body: {
          companyId,
          deviceId: "device-1",
          expoPushToken: "ExponentPushToken[abc]",
          platform: "ios",
          publicKeyPem: publicKey,
          keyAlgorithm: "P-256",
        },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      return { companyId, issueId, interactionId: interaction.id, privateKey, harness };
    }

    function grantRequest(interactionId: string, overrides: Partial<HydrationGrantRequest> = {}): HydrationGrantRequest {
      return {
        interactionId,
        profileId: "profile-1",
        siteBindingIds: ["binding-a", "binding-b"],
        allowedRuntimeRegion: "us-east-1",
        allowedCapabilities: ["navigate", "fill_form"],
        nonce: "nonce-1",
        signedAt: "2026-07-23T00:00:00.000Z",
        ...overrides,
      };
    }

    function grantBody(
      companyId: string,
      issueId: string,
      request: HydrationGrantRequest,
      signature: string,
      extras: Record<string, unknown> = {},
    ) {
      return {
        companyId,
        issueId,
        deviceId: "device-1",
        request,
        signature,
        browserRuntimeId: TEST_BROWSER_RUNTIME_ID,
        ...extras,
      };
    }

    it("accepts a validly signed grant, resolves the interaction, and returns the issued grant", async () => {
      const { companyId, issueId, interactionId, privateKey, harness } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);
      const acceptSpy = vi.spyOn(harness.ctx.issues, "acceptInteraction");

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      expect(response?.status ?? 200).toBe(200);
      expect(response?.body).toMatchObject({
        grant: {
          issuer: "paperclip",
          deviceId: "device-1",
          profileId: "profile-1",
          siteBindingIds: ["binding-a", "binding-b"],
          companyId,
          allowedRuntimeRegion: "us-east-1",
          allowedCapabilities: ["navigate", "fill_form"],
          policyVersion: 1,
          nonce: "nonce-1",
          signature,
          applicationClientId: TEST_APPLICATION_CLIENT_ID,
          browserRuntimeId: TEST_BROWSER_RUNTIME_ID,
          allowedOperation: "hydrate_profile",
        },
      });
      const grant = (response?.body as { grant?: { issuerMac?: string; grantId?: string } })?.grant;
      expect(grant?.issuerMac).toBeTruthy();

      // Lane E / P6: grant is passed into acceptInteraction for persistence on
      // the interaction result (continuation wake → attachHydrationGrantRunMetadata).
      expect(acceptSpy).toHaveBeenCalledWith(
        issueId,
        interactionId,
        {},
        companyId,
        expect.objectContaining({
          actorUserId: BOARD_USER_ID,
          hydrationGrant: expect.objectContaining({
            grantId: grant?.grantId,
            issuer: "paperclip",
            issuerMac: expect.any(String),
          }),
        }),
      );

      const stillPending = await plugin.definition.onApiRequest?.({
        routeKey: "list-approvals",
        method: "GET",
        path: "/approvals",
        params: {},
        query: { companyId },
        body: null,
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(stillPending?.body).toEqual([]);
    });

    it("rejects a resubmission of an already-accepted interaction instead of issuing a second grant", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const firstRequest = grantRequest(interactionId);
      const firstSignature = signGrantRequest(firstRequest, privateKey);

      const first = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, firstRequest, firstSignature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(first?.status ?? 200).toBe(200);

      // A second submission for the same interaction -- freshly signed, not
      // a byte-identical replay -- must not produce a second HydrationGrant
      // (a new grantId each time would be real replay-amplification). The
      // interaction no longer appears in listPendingInteractions once
      // accepted, so this 404s before signature verification or grant
      // construction ever runs a second time.
      const secondRequest = grantRequest(interactionId, { nonce: "nonce-2" });
      const secondSignature = signGrantRequest(secondRequest, privateKey);
      const second = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, secondRequest, secondSignature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(second?.status).toBe(404);
    });

    it("rejects a request whose allowedCapabilities is present but malformed, instead of silently treating it as empty", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: {
          ...grantBody(companyId, issueId, request, signature),
          // signature was computed over the well-formed request above, but the
          // wire body's allowedCapabilities is malformed -- must 400, not
          // silently coerce to [] and proceed (which would also fail signature
          // verification anyway, but for the wrong reason).
          request: { ...request, allowedCapabilities: [42, "navigate"] },
        },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("rejects a grant request scoped beyond what the interaction presented", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId, { siteBindingIds: ["binding-a", "binding-b", "binding-not-presented"] });
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("rejects a request whose interactionId doesn't match the route", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(randomUUID());
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("rejects a signature from a device other than the one it claims to be", async () => {
      const { companyId, issueId, interactionId } = await setupGrantScenario();
      const impostor = generateDeviceKeypair();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, impostor.privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(401);
    });

    it("rejects a grant from a device that has been reported lost", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();

      const reported = await plugin.definition.onApiRequest?.({
        routeKey: "report-lost-device",
        method: "POST",
        path: "/devices/device-1/report-lost",
        params: { deviceId: "device-1" },
        query: {},
        body: { companyId },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(reported?.body).toMatchObject({ revoked: true });

      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);
      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(403);
    });

    it("rejects a deviceId that has no registered signing key", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      await plugin.definition.onApiRequest?.({
        routeKey: "register-device",
        method: "POST",
        path: "/devices",
        params: {},
        query: {},
        body: { companyId, deviceId: "device-no-key", expoPushToken: "ExponentPushToken[nokey]", platform: "android" },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);
      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: {
          ...grantBody(companyId, issueId, request, signature),
          deviceId: "device-no-key",
        },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("fail-closed: 503 when plugin applicationClientId is missing (ownership / issuer config)", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario({}, { applicationClientId: null });
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(503);
    });

    it("fail-closed: 400 when neither browserRuntimeId nor executionId is provided", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: {
          companyId,
          issueId,
          deviceId: "device-1",
          request,
          signature,
        },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("fail-closed: 503 when PAPERCLIP_HYDRATION_GRANT_HMAC_KEY is unset", async () => {
      delete process.env[PAPERCLIP_HYDRATION_GRANT_HMAC_ENV];
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(503);
    });

    // SEC-DEC-712: endpoint-level coverage of the type/v discriminator —
    // real device keys, real canonicalizers, real issuance seam (no mocks).
    it("passes a device-signed type/v pair through to issuance and emits claims type/v when the emit flag is ON (SEC-DEC-712)", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      process.env[PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV] = "true";
      try {
        // Post-PR-C phone: the pair is inside the device-signed bytes. If the
        // endpoint dropped the fields, this signature would not verify.
        const request = grantRequest(interactionId, { type: "hydration", v: 1 });
        const signature = signGrantRequest(request, privateKey);

        const response = await plugin.definition.onApiRequest?.({
          routeKey: "respond-with-grant",
          method: "POST",
          path: `/approvals/${interactionId}/respond-with-grant`,
          params: { interactionId },
          query: {},
          body: grantBody(companyId, issueId, request, signature),
          actor: apiActor(BOARD_USER_ID),
          companyId,
          headers: {},
        });

        expect(response?.status ?? 200).toBe(200);
        const grant = (response?.body as { grant: HydrationGrant }).grant;
        expect(grant.type).toBe("hydration");
        expect(grant.v).toBe(1);
        // The pair is genuinely inside the issuerMac bytes — recompute.
        const { issuerMac, signature: _s, ...unsigned } = grant;
        void _s;
        expect(issuerMac).toBe(computeIssuerMac(unsigned, TEST_HYDRATION_GRANT_HMAC_KEY));
      } finally {
        delete process.env[PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV];
      }
    });

    it("legacy untyped request with the emit flag OFF issues a grant with no type/v keys (byte-compat, SEC-DEC-712)", async () => {
      expect(process.env[PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]).toBeUndefined();
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      expect(response?.status ?? 200).toBe(200);
      const grant = (response?.body as { grant: HydrationGrant }).grant;
      expect("type" in grant).toBe(false);
      expect("v" in grant).toBe(false);
    });

    it("rejects a device-signed federated_cred request without resolving the interaction (fail closed, SEC-DEC-712)", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      // Genuinely signed for the wrong class — signature verifies, class must not.
      const request = grantRequest(interactionId, { type: "federated_cred", v: 1 });
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);

      // Nothing was issued or resolved — the interaction is still pending.
      const stillPending = await plugin.definition.onApiRequest?.({
        routeKey: "list-approvals",
        method: "GET",
        path: "/approvals",
        params: {},
        query: { companyId },
        body: null,
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect((stillPending?.body as unknown[]).length).toBe(1);
    });

    it("rejects request.type outside the enum with 400 (structural parse, SEC-DEC-712)", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: {
          ...grantBody(companyId, issueId, request, signature),
          request: { ...request, type: "browser" },
        },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });

    it("rejects a broken pair at the endpoint — device-signed type without v (fail closed, SEC-DEC-712)", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId, { type: "hydration" });
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: grantBody(companyId, issueId, request, signature),
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(response?.status).toBe(400);
    });
  });

  it("rejects requests without an authenticated board user", async () => {
    const companyId = randomUUID();
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    await expect(plugin.definition.onApiRequest?.({
      routeKey: "list-approvals",
      method: "GET",
      path: "/approvals",
      params: {},
      query: { companyId },
      body: null,
      actor: { actorType: "agent", actorId: "agent-1", userId: null, agentId: "agent-1", runId: null },
      companyId,
      headers: {},
    })).rejects.toThrow("authenticated board user");
  });

  describe("push send on issue.thread_interaction.created", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    async function registerPushDevice(
      companyId: string,
      deviceId: string,
      token: string,
      actorUserId: string = BOARD_USER_ID,
    ) {
      await plugin.definition.onApiRequest?.({
        routeKey: "register-device",
        method: "POST",
        path: "/devices",
        params: {},
        query: {},
        body: { companyId, deviceId, expoPushToken: token, platform: "ios" },
        actor: apiActor(actorUserId),
        companyId,
        headers: {},
      });
    }

    function mockExpoFetch(tickets: unknown) {
      const calls: Array<{ url: string; body: unknown }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body });
        return new Response(JSON.stringify({ data: tickets }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      return calls;
    }

    it("declares issues.read and http.outbound for assignee lookup and Expo send", () => {
      expect(manifest.capabilities).toContain("issues.read");
      expect(manifest.capabilities).toContain("http.outbound");
    });

    it("sends exactly one Expo push for an enabled device with the category allowed", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const interactionId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Needs approval", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");

      const calls = mockExpoFetch([{ status: "ok", id: "ticket-1" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId,
          interactionKind: "request_confirmation",
          notificationCategory: "action_confirmation",
          notificationUrgency: "normal",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://exp.host/--/api/v2/push/send");
      expect(calls[0]?.body).toEqual([
        expect.objectContaining({
          to: "ExponentPushToken[live]",
          title: "Approval needed",
          priority: "high",
          interruptionLevel: "time-sensitive",
          channelId: "proxy_alerts",
          data: {
            type: "interaction_pending",
            companyId,
            interactionId,
            issueId,
            notificationCategory: "action_confirmation",
          },
        }),
      ]);
      const msg = (calls[0]?.body as Array<Record<string, unknown>>)[0];
      expect(msg).not.toHaveProperty("categoryId");
      const data = msg?.data as Record<string, unknown>;
      expect(data).not.toHaveProperty("prompt");
      expect(JSON.stringify(calls[0]?.body)).not.toMatch(/Ship|secret|password|grant/i);
      // Negative (SEC-DEC-712): a plain confirmation is not a signing
      // approval — it must not claim to authorize anything.
      expect(JSON.stringify(calls[0]?.body)).not.toContain("Authorizing:");
    });

    it("attaches Approve/View categoryId for security_sensitive pushes", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const interactionId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Secure access", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");

      const calls = mockExpoFetch([{ status: "ok", id: "ticket-sec" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId,
          interactionTitle: "LegalZoom sign-in approval",
          identifier: "VAN-1",
          interactionKind: "request_confirmation",
          notificationCategory: "security_sensitive",
          notificationUrgency: "time_sensitive",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.body).toEqual([
        expect.objectContaining({
          to: "ExponentPushToken[live]",
          title: "Access Requested",
          // SEC-DEC-712 / AUTH-PLANE-S1 Stage 6: the server-composed body is
          // what iOS background (category kept) and Android secure-channel
          // deliveries show verbatim — it must state the class of authority
          // being signed. Event carries no class field (Phase 1–2 untyped) →
          // hydration copy by default. String must stay byte-identical to
          // proxy-mobile's grantClassAuthorizationLine("hydration").
          body: "We need LegalZoom access to complete this task.\nAuthorizing: Browser session access",
          sound: "default",
          priority: "high",
          categoryId: "proxySecureAccess",
          interruptionLevel: "time-sensitive",
          channelId: "proxy_secure_access",
          mutableContent: true,
          data: {
            type: "interaction_pending",
            companyId,
            interactionId,
            issueId,
            notificationCategory: "security_sensitive",
            categoryId: "proxySecureAccess",
          },
        }),
      ]);
      // Still must not leak prompt / secrets into the Expo payload. The
      // class line says "Authorizing: Browser session access" — deliberately
      // no "grant" substring, so this guard keeps holding.
      expect(JSON.stringify(calls[0]?.body)).not.toMatch(/password|secret|grant/i);
    });

    it("keeps the grant-class line when a security_sensitive event carries no titles (resolver fallback)", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Secure access", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");

      const calls = mockExpoFetch([{ status: "ok", id: "ticket-sec2" }]);
      // Generic POST /interactions route shape: no interactionTitle/identifier
      // in the event details — copy context resolves from the host, and the
      // class line must survive that path unconditionally.
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId: randomUUID(),
          interactionKind: "request_confirmation",
          notificationCategory: "security_sensitive",
          notificationUrgency: "time_sensitive",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      expect(calls).toHaveLength(1);
      const msg = (calls[0]?.body as Array<Record<string, unknown>>)[0];
      expect(String(msg?.body)).toMatch(/\nAuthorizing: Browser session access$/);
    });

    it("adds the grant-class line for browser_takeover action_confirmation pushes via the pending row", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      // Test-fixture capability superset: the plugin itself never creates
      // interactions, but the harness needs `issue.interactions.create` so the
      // test can seed a real pending browser_takeover row for the resolver to
      // find. The code under test runs with its normal read capabilities.
      const harness = createTestHarness({
        manifest: { ...manifest, capabilities: [...manifest.capabilities, "issue.interactions.create"] },
      });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Drive access", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");

      const created = await harness.ctx.issues.createInteraction(
        issueId,
        {
          kind: "request_confirmation",
          continuationPolicy: "wake_assignee_on_accept",
          title: "Drive sign-in approval",
          payload: {
            version: 1,
            prompt: "Authorize a delegated browser session for Drive?",
            actionType: "browser_takeover",
            // Low/medium risk tier + non-always-sensitive reason: the exact
            // combination that lands as action_confirmation instead of
            // security_sensitive, yet still ends in Face ID signing.
            hydrationReason: "FIRST_SESSION_ACTIVATION",
            riskTier: "medium",
            profileId: "profile-1",
            siteBindingIds: ["site-drive-google-com"],
          },
        },
        companyId,
      );

      const calls = mockExpoFetch([{ status: "ok", id: "ticket-takeover" }]);
      // Plugin-host emitter shape: titles embedded, no actionType — before
      // Stage 6 the resolver was skipped here and the signing approval shipped
      // without the class line.
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId: created.id,
          interactionTitle: "Drive sign-in approval",
          identifier: "T-1",
          interactionKind: "request_confirmation",
          notificationCategory: "action_confirmation",
          notificationUrgency: "normal",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      expect(calls).toHaveLength(1);
      const msg = (calls[0]?.body as Array<Record<string, unknown>>)[0];
      expect(msg?.title).toBe("Drive sign-in approval");
      expect(msg?.body).toBe("Open Proxy to review.\nAuthorizing: Browser session access");
      // Still a plain confirmation shade: no Approve/View secure category.
      expect(msg).not.toHaveProperty("categoryId");
    });

    it("adds the grant-class line when the event itself carries actionType (browser-access route shape)", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Drive access", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");

      const calls = mockExpoFetch([{ status: "ok", id: "ticket-ba" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId: randomUUID(),
          interactionKind: "request_confirmation",
          notificationCategory: "action_confirmation",
          notificationUrgency: "normal",
          actionType: "browser_takeover",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      expect(calls).toHaveLength(1);
      const msg = (calls[0]?.body as Array<Record<string, unknown>>)[0];
      expect(String(msg?.body)).toMatch(/\nAuthorizing: Browser session access$/);
    });

    it("sends zero Expo calls when the notification category is disabled", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Needs approval", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-1", "ExponentPushToken[live]");
      await plugin.definition.onApiRequest?.({
        routeKey: "update-notification-preferences",
        method: "PATCH",
        path: "/notification-preferences",
        params: {},
        query: {},
        body: { companyId, action_confirmation: false },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      const calls = mockExpoFetch([{ status: "ok" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        {
          interactionId: randomUUID(),
          notificationCategory: "action_confirmation",
        },
        { companyId, entityId: issueId, entityType: "issue" },
      );
      expect(calls).toHaveLength(0);
    });

    it("skips revoked devices and agent-only issues", async () => {
      const companyId = randomUUID();
      const userIssueId = randomUUID();
      const agentIssueId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [
          issue({ id: userIssueId, companyId, title: "User assigned", assigneeUserId: BOARD_USER_ID }),
          issue({ id: agentIssueId, companyId, title: "Agent assigned", assigneeAgentId: "agent-1", assigneeUserId: null }),
        ],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "phone-lost", "ExponentPushToken[lost]");
      await plugin.definition.onApiRequest?.({
        routeKey: "report-lost-device",
        method: "POST",
        path: "/devices/phone-lost/report-lost",
        params: { deviceId: "phone-lost" },
        query: {},
        body: { companyId },
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });

      const calls = mockExpoFetch([{ status: "ok" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        { interactionId: randomUUID(), notificationCategory: "action_confirmation" },
        { companyId, entityId: userIssueId, entityType: "issue" },
      );
      await harness.emit(
        "issue.thread_interaction.created",
        { interactionId: randomUUID(), notificationCategory: "action_confirmation" },
        { companyId, entityId: agentIssueId, entityType: "issue" },
      );
      expect(calls).toHaveLength(0);
    });

    it("never sends to a different board user's registered devices", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const otherUserId = "board-user-other";
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Assigned to A", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      // Only the non-assignee has a device registered.
      await registerPushDevice(companyId, "other-phone", "ExponentPushToken[other]", otherUserId);

      const calls = mockExpoFetch([{ status: "ok" }]);
      await harness.emit(
        "issue.thread_interaction.created",
        { interactionId: randomUUID(), notificationCategory: "action_confirmation" },
        { companyId, entityId: issueId, entityType: "issue" },
      );
      expect(calls).toHaveLength(0);
    });

    it("disables a device when Expo returns DeviceNotRegistered", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const harness = createTestHarness({ manifest });
      harness.seed({
        issues: [issue({ id: issueId, companyId, title: "Needs approval", assigneeUserId: BOARD_USER_ID })],
      });
      await plugin.definition.setup(harness.ctx);
      await registerPushDevice(companyId, "stale-phone", "ExponentPushToken[stale]");

      mockExpoFetch([{
        status: "error",
        message: "\"ExponentPushToken[stale]\" is not a registered push notification recipient",
        details: { error: "DeviceNotRegistered" },
      }]);

      await harness.emit(
        "issue.thread_interaction.created",
        { interactionId: randomUUID(), notificationCategory: "security_sensitive" },
        { companyId, entityId: issueId, entityType: "issue" },
      );

      const listed = await plugin.definition.onApiRequest?.({
        routeKey: "list-devices",
        method: "GET",
        path: "/devices",
        params: {},
        query: { companyId },
        body: null,
        actor: apiActor(BOARD_USER_ID),
        companyId,
        headers: {},
      });
      expect(listed?.body).toEqual([
        expect.objectContaining({ deviceId: "stale-phone", enabled: false }),
      ]);
    });

    it("does not throw on malformed events", async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);
      const calls = mockExpoFetch([{ status: "ok" }]);
      await expect(harness.emit("issue.thread_interaction.created", { nope: true }, {
        companyId: randomUUID(),
        entityId: randomUUID(),
        entityType: "issue",
      })).resolves.toBeUndefined();
      expect(calls).toHaveLength(0);
    });
  });
});
