import { generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema, type Issue } from "@paperclipai/shared";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { canonicalizeHydrationGrantRequest, type HydrationGrantRequest } from "../src/hydration-grant.js";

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
      apiRoutes: expect.arrayContaining([
        expect.objectContaining({ routeKey: "list-approvals", auth: "board" }),
        expect.objectContaining({ routeKey: "accept-approval", auth: "board" }),
        expect.objectContaining({ routeKey: "reject-approval", auth: "board" }),
        expect.objectContaining({ routeKey: "respond-approval", auth: "board" }),
      ]),
    });
    for (const route of manifest.apiRoutes ?? []) {
      expect(route.auth).toBe("board");
    }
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
    async function setupGrantScenario(payloadOverrides: Record<string, unknown> = {}) {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const harness = createTestHarness({
        manifest,
        capabilities: [...manifest.capabilities, "issue.interactions.create"],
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

      return { companyId, issueId, interactionId: interaction.id, privateKey };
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

    it("accepts a validly signed grant, resolves the interaction, and returns the issued grant", async () => {
      const { companyId, issueId, interactionId, privateKey } = await setupGrantScenario();
      const request = grantRequest(interactionId);
      const signature = signGrantRequest(request, privateKey);

      const response = await plugin.definition.onApiRequest?.({
        routeKey: "respond-with-grant",
        method: "POST",
        path: `/approvals/${interactionId}/respond-with-grant`,
        params: { interactionId },
        query: {},
        body: { companyId, issueId, deviceId: "device-1", request, signature },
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
        },
      });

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
        body: { companyId, issueId, deviceId: "device-1", request: firstRequest, signature: firstSignature },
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
        body: { companyId, issueId, deviceId: "device-1", request: secondRequest, signature: secondSignature },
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
          companyId,
          issueId,
          deviceId: "device-1",
          // signature was computed over the well-formed request above, but the
          // wire body's allowedCapabilities is malformed -- must 400, not
          // silently coerce to [] and proceed (which would also fail signature
          // verification anyway, but for the wrong reason).
          request: { ...request, allowedCapabilities: [42, "navigate"] },
          signature,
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
        body: { companyId, issueId, deviceId: "device-1", request, signature },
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
        body: { companyId, issueId, deviceId: "device-1", request, signature },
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
        body: { companyId, issueId, deviceId: "device-1", request, signature },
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
        body: { companyId, issueId, deviceId: "device-1", request, signature },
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
        body: { companyId, issueId, deviceId: "device-no-key", request, signature },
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
});
