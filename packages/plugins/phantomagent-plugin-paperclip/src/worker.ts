import { definePlugin, runWorker, type PluginApiRequestInput, type PluginApiResponse, type PluginContext } from "@paperclipai/plugin-sdk";
import {
  getPaperclipHydrationGrantHmacKey,
  hostToSiteBindingSlug,
  HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
  isHydrationGrantTypeValue,
  normalizeHydrationGrantHost,
  PAPERCLIP_HYDRATION_GRANT_HMAC_ENV,
  verifyAndBuildHydrationGrant,
  type HydrationGrantRequest,
  type PresentedHydrationScope,
} from "./hydration-grant.js";
import {
  handleInteractionCreatedPush,
  handleRecommendationReminderPush,
  handleRoomMentionCreatedPush,
  handleWorkBlockedPush,
  handleWorkNeedsYouPush,
  handleWorkReadyPush,
  NOTIFICATION_CATEGORY_KEYS,
  pushSendDepsFromContext,
  type NotificationCategoryKey,
} from "./push-send.js";
import { mintBrowserSessionViewer } from "./browser-viewer.js";

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};
import {
  EXEMPT_BUDGETS,
  EXEMPT_GATE_TIER,
  handleBillingCatalog,
  handleBillingChangePlan,
  handleBillingCheckout,
  handleBillingPortal,
  handleBillingStatus,
  handleStripeWebhook,
  hasProviderSignInEntitlement,
  initializeExemptBillingState,
  initializeTrialBillingState,
  isActorBillingExempt,
  parseSubscriptionTier,
  readProviderSignInCapability,
  syncOuBudgetBestEffort,
  TIER_BUDGETS,
  type SubscriptionTier as BillingSubscriptionTier,
} from "./billing.js";

/**
 * Placeholder until a real versioned hydration policy store exists (part of
 * the not-yet-built session-plane persistence layer). Bump manually if the
 * risk-tier validity table in hydration-grant.ts ever changes shape.
 */
const HYDRATION_GRANT_POLICY_VERSION = 1;

const DEVICES_NAMESPACE = "proxy.push.devices";
const PREFERENCES_NAMESPACE = "proxy.notification.preferences";
/**
 * Deliberately disjoint from DEVICES_NAMESPACE (keyed by userId, whole-array
 * overwrite) and keyed by deviceId instead of userId: plugin_state.set is
 * last-write-wins with no CAS (server/src/services/plugin-state-store.ts), so
 * a routine push-token-refresh write and a revocation-flip write must never
 * share a key -- see docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md, "Next
 * slice" decision 2.
 */
const REVOCATIONS_NAMESPACE = "proxy.device.revocations";
/**
 * deviceId -> owning userId, keyed by deviceId (company-wide, cross-user).
 * Exists solely so `register-device` can refuse to let one user claim a
 * deviceId another user already registered -- without this, `deviceId` is
 * just a client-supplied string with no uniqueness guarantee, which makes
 * report-lost-device's "only your own device" check trivially bypassable
 * (register the victim's known/guessed deviceId under your own account, then
 * report it lost). Also protects against organic collisions: proxy-mobile's
 * device-id generation can fall back to a shared model-name string when a
 * stronger platform id is unavailable, so two different users on the same
 * phone model could otherwise collide with no malicious intent at all.
 */
const DEVICE_OWNERS_NAMESPACE = "proxy.device.owners";
/** Instance-scoped subject → company map for Proxy SSO onboarding. */
const IDENTITY_NAMESPACE = "proxy.identity";
const IDENTITY_MAP_KEY = "companyMap";

type SubscriptionTier = BillingSubscriptionTier;

type IdentityCompanyMapping = {
  subjectId: string;
  companyId: string;
  /** Better Auth board user id (membership principal). */
  principalId: string;
  displayName: string;
  createdAt: string;
  subscriptionTier: SubscriptionTier;
  companyBudgetMonthlyCents: number;
  /** Null when unrestricted (billing exempt / Phantom hard budget gate off). */
  aiMonthlyLimitUsd: number | null;
};

async function updateIdentityMapTier(
  ctx: PluginContext,
  companyId: string,
  patch: {
    subscriptionTier: SubscriptionTier;
    companyBudgetMonthlyCents: number;
    aiMonthlyLimitUsd: number | null;
  },
): Promise<void> {
  const map = await readIdentityMap(ctx);
  let changed = false;
  for (const [subjectId, entry] of Object.entries(map)) {
    if (entry.companyId !== companyId) continue;
    map[subjectId] = { ...entry, ...patch };
    changed = true;
  }
  if (changed) await writeIdentityMap(ctx, map);
}

function isIdentityCompanyMapping(value: unknown): value is IdentityCompanyMapping {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.subjectId === "string"
    && typeof value.companyId === "string"
    && typeof value.principalId === "string"
    && typeof value.displayName === "string"
    && typeof value.createdAt === "string"
    && (value.subscriptionTier === "trial" || value.subscriptionTier === "basic" || value.subscriptionTier === "power")
    && typeof value.companyBudgetMonthlyCents === "number"
    && (value.aiMonthlyLimitUsd === null || typeof value.aiMonthlyLimitUsd === "number")
  );
}

async function readIdentityMap(ctx: PluginContext): Promise<Record<string, IdentityCompanyMapping>> {
  const value = await ctx.state.get({
    scopeKind: "instance",
    namespace: IDENTITY_NAMESPACE,
    stateKey: IDENTITY_MAP_KEY,
  });
  if (!isPlainRecord(value)) return {};
  const out: Record<string, IdentityCompanyMapping> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isIdentityCompanyMapping(entry)) out[key] = entry;
  }
  return out;
}

async function writeIdentityMap(
  ctx: PluginContext,
  map: Record<string, IdentityCompanyMapping>,
): Promise<void> {
  await ctx.state.set(
    { scopeKind: "instance", namespace: IDENTITY_NAMESPACE, stateKey: IDENTITY_MAP_KEY },
    map,
  );
}

type NotificationPreferences = Record<NotificationCategoryKey, boolean>;

const DEFAULT_PREFERENCES: NotificationPreferences = {
  info_needed: true,
  proposed_work: true,
  work_ready: true,
  action_confirmation: true,
  security_sensitive: true,
};

/**
 * Only P-256 is supported: this is what iOS Secure Enclave and Android
 * Keystore/StrongBox actually offer for hardware-backed, non-exportable
 * asymmetric keys (Secure Enclave does not support ed25519). See
 * docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md, "Next slice" decision 1.
 */
const DEVICE_SIGNING_KEY_ALGORITHMS = ["P-256"] as const;
type DeviceSigningKeyAlgorithm = (typeof DEVICE_SIGNING_KEY_ALGORITHMS)[number];

interface DeviceRecord {
  deviceId: string;
  platform: "ios" | "android";
  expoPushToken: string;
  enabled: boolean;
  appVersion: string | null;
  registeredAt: string;
  lastSeenAt: string;
  /**
   * Public half of the device's hardware-backed grant-signing keypair
   * (SPKI PEM), registered once the native key module (proxy-mobile M1) has
   * generated one. Optional: absent until a device has been through that
   * flow, and older stored records predate this field entirely. Verified
   * against this at grant-response time (P4/P5) -- never trust a signature
   * from a key this plugin didn't register itself.
   */
  publicKeyPem?: string | null;
  keyAlgorithm?: DeviceSigningKeyAlgorithm | null;
}

function isDeviceRecord(value: unknown): value is DeviceRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.deviceId === "string"
    && (record.platform === "ios" || record.platform === "android")
    && typeof record.expoPushToken === "string"
  );
}

function isDeviceSigningKeyAlgorithm(value: string): value is DeviceSigningKeyAlgorithm {
  return (DEVICE_SIGNING_KEY_ALGORITHMS as readonly string[]).includes(value);
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Strict: returns null (reject) rather than silently dropping malformed entries. */
function stringArrayField(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) return null;
    result.push(entry);
  }
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readDevices(ctx: PluginContext, companyId: string, userId: string): Promise<DeviceRecord[]> {
  const value = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: DEVICES_NAMESPACE,
    stateKey: userId,
  });
  const record = isPlainRecord(value) ? value : null;
  const devices = record?.devices;
  return Array.isArray(devices) ? devices.filter(isDeviceRecord) : [];
}

async function writeDevices(ctx: PluginContext, companyId: string, userId: string, devices: DeviceRecord[]): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, namespace: DEVICES_NAMESPACE, stateKey: userId },
    { devices },
  );
}

interface DeviceRevocationRecord {
  deviceId: string;
  revoked: boolean;
  revokedAt: string | null;
  reportedByUserId: string | null;
}

function isDeviceRevocationRecord(value: unknown): value is DeviceRevocationRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.deviceId === "string" && typeof record.revoked === "boolean";
}

/** Not-found and not-revoked are the same thing: a device with no revocation record at all is not revoked. */
async function readRevocation(ctx: PluginContext, companyId: string, deviceId: string): Promise<DeviceRevocationRecord> {
  const value = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: REVOCATIONS_NAMESPACE,
    stateKey: deviceId,
  });
  if (isDeviceRevocationRecord(value)) return value;
  return { deviceId, revoked: false, revokedAt: null, reportedByUserId: null };
}

async function isDeviceRevoked(ctx: PluginContext, companyId: string, deviceId: string): Promise<boolean> {
  const revocation = await readRevocation(ctx, companyId, deviceId);
  return revocation.revoked;
}

async function writeRevocation(ctx: PluginContext, companyId: string, record: DeviceRevocationRecord): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, namespace: REVOCATIONS_NAMESPACE, stateKey: record.deviceId },
    record,
  );
}

async function readDeviceOwner(ctx: PluginContext, companyId: string, deviceId: string): Promise<string | null> {
  const value = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: DEVICE_OWNERS_NAMESPACE,
    stateKey: deviceId,
  });
  const record = isPlainRecord(value) ? value : null;
  return typeof record?.userId === "string" ? record.userId : null;
}

async function claimDeviceOwner(ctx: PluginContext, companyId: string, deviceId: string, userId: string): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, namespace: DEVICE_OWNERS_NAMESPACE, stateKey: deviceId },
    { deviceId, userId },
  );
}

async function readPreferences(ctx: PluginContext, companyId: string, userId: string): Promise<NotificationPreferences> {
  const value = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: PREFERENCES_NAMESPACE,
    stateKey: userId,
  });
  const stored = isPlainRecord(value) ? value : {};
  const merged = { ...DEFAULT_PREFERENCES };
  let missingCategory = false;
  for (const key of NOTIFICATION_CATEGORY_KEYS) {
    if (typeof stored[key] === "boolean") {
      merged[key] = stored[key] as boolean;
    } else {
      missingCategory = true;
    }
  }
  // Persist newly introduced categories (e.g. work_ready) so GET/PATCH never
  // return partial maps that look like toggles stuck off in the mobile UI.
  if (missingCategory) {
    await writePreferences(ctx, companyId, userId, merged);
  }
  return merged;
}

async function writePreferences(ctx: PluginContext, companyId: string, userId: string, preferences: NotificationPreferences): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, namespace: PREFERENCES_NAMESPACE, stateKey: userId },
    preferences,
  );
}

/** Mark a device disabled after Expo reports DeviceNotRegistered (token permanently dead). */
async function disableDevice(ctx: PluginContext, companyId: string, userId: string, deviceId: string): Promise<void> {
  const existing = await readDevices(ctx, companyId, userId);
  const next = existing.map((device) => (
    device.deviceId === deviceId ? { ...device, enabled: false, lastSeenAt: new Date().toISOString() } : device
  ));
  await writeDevices(ctx, companyId, userId, next);
}

function requireBoardUser(input: PluginApiRequestInput): string {
  const userId = input.actor.userId ?? (input.actor.actorType === "user" ? input.actor.actorId : null);
  if (!userId) throw new Error("This route requires an authenticated board user");
  return userId;
}

let pluginCtx: PluginContext | null = null;

function requireCtx(): PluginContext {
  if (!pluginCtx) throw new Error("Plugin context is not ready");
  return pluginCtx;
}

/**
 * Map an error thrown by a `ctx.providerConnections.*` call onto a
 * mobile-shaped HTTP response. The control-plane service throws HttpError
 * (status + details.code, e.g. 409 PROVIDER_ALREADY_CONNECTED); across the RPC
 * bridge that same status/code rides the JSON-RPC error `data`. Either shape is
 * surfaced so the mobile `ApiError` can read (status, message, code). Anything
 * without a usable HTTP status falls back to 500.
 */
function providerConnectionErrorResponse(err: unknown): PluginApiResponse {
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : {};
  const statusRaw =
    typeof record.status === "number"
      ? record.status
      : typeof data.status === "number"
        ? data.status
        : null;
  const status = statusRaw !== null && statusRaw >= 400 && statusRaw <= 599 ? statusRaw : 500;
  const detailsCode =
    record.details && typeof record.details === "object"
      ? (record.details as Record<string, unknown>).code
      : undefined;
  const code =
    typeof detailsCode === "string" && detailsCode
      ? detailsCode
      : typeof data.code === "string" && data.code
        ? data.code
        : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return { status, body: code ? { error: message, code } : { error: message } };
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginCtx = ctx;
    const pushDeps = pushSendDepsFromContext(ctx, {
      readDevices: (companyId, userId) => readDevices(ctx, companyId, userId),
      readPreferences: (companyId, userId) => readPreferences(ctx, companyId, userId),
      isDeviceRevoked: (companyId, deviceId) => isDeviceRevoked(ctx, companyId, deviceId),
      disableDevice: (companyId, userId, deviceId) => disableDevice(ctx, companyId, userId, deviceId),
    });
    ctx.events.on("issue.thread_interaction.created", async (event) => {
      await handleInteractionCreatedPush(event, pushDeps);
    });
    ctx.events.on("room.mention.created", async (event) => {
      await handleRoomMentionCreatedPush(event, pushDeps);
    });
    ctx.events.on("conference_room.recommendation.reminder", async (event) => {
      await handleRecommendationReminderPush(event, pushDeps);
    });
    ctx.events.on("conference_room.work.ready", async (event) => {
      await handleWorkReadyPush(event, pushDeps);
    });
    ctx.events.on("conference_room.work.blocked", async (event) => {
      await handleWorkBlockedPush(event, pushDeps);
    });
    ctx.events.on("conference_room.work.needs_you", async (event) => {
      await handleWorkNeedsYouPush(event, pushDeps);
    });
    ctx.logger.info("phantomagent.plugin-paperclip worker setup complete");
  },

  async onApiRequest(input: PluginApiRequestInput): Promise<PluginApiResponse> {
    const ctx = requireCtx();
    switch (input.routeKey) {
      case "bootstrap-company": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const subjectId = stringField(body.subjectId);
        if (!subjectId) return { status: 400, body: { error: "subjectId is required" } };

        const map = await readIdentityMap(ctx);
        const existing = map[subjectId];
        // subjectId is client-supplied and not otherwise authenticated. This
        // used to return `existing` (companyId/principalId/budget included)
        // to *any* caller who supplied a matching subjectId, with no check
        // that the caller is the real user it was bootstrapped for -- one
        // board user could read another user's companyId/principalId by
        // reusing or guessing their subjectId. Only take the cached fast
        // path when the authenticated caller is who it was created for;
        // otherwise refuse rather than leak or silently rebind it.
        if (existing) {
          if (existing.principalId !== userId) {
            return { status: 403, body: { error: "This identity is already bound to a different account" } };
          }
          // Heal stale identity-map siblings: before companies.bootstrap became
          // oldest-owned idempotent, a wiped/remapped subject could mint a
          // second empty personal company. The map entry still points at that
          // twin while the owner's real work lives on the oldest owned company.
          // Re-run bootstrap reuse and rewrite the map when they diverge.
          const { company } = await ctx.companies.bootstrap({
            name: existing.displayName,
            budgetMonthlyCents: existing.companyBudgetMonthlyCents,
            ownerPrincipalId: userId,
            actorUserId: userId,
          });
          if (company.id !== existing.companyId) {
            const healed: IdentityCompanyMapping = {
              ...existing,
              companyId: company.id,
            };
            map[subjectId] = healed;
            await writeIdentityMap(ctx, map);
            return {
              body: {
                ...healed,
                isNewCompany: false,
                budgetPolicySynced: true,
              },
            };
          }
          return {
            body: {
              ...existing,
              isNewCompany: false,
              budgetPolicySynced: true,
            },
          };
        }

        const actorEmail = stringField(input.actor.email);
        const billingExempt = isActorBillingExempt({ email: actorEmail, subjectId });
        const subscriptionTier = billingExempt
          ? EXEMPT_GATE_TIER
          : parseSubscriptionTier(body.subscriptionTier);
        const budget = billingExempt
          ? EXEMPT_BUDGETS
          : TIER_BUDGETS[subscriptionTier];
        const displayName =
          stringField(body.displayName)
          ?? stringField(body.companyDisplayName)
          ?? "My Company";

        const { company, isNewCompany } = await ctx.companies.bootstrap({
          name: displayName,
          budgetMonthlyCents: budget.companyBudgetMonthlyCents,
          ownerPrincipalId: userId,
          actorUserId: userId,
        });

        const mapping: IdentityCompanyMapping = {
          subjectId,
          companyId: company.id,
          principalId: userId,
          displayName,
          createdAt: new Date().toISOString(),
          subscriptionTier,
          companyBudgetMonthlyCents: budget.companyBudgetMonthlyCents,
          aiMonthlyLimitUsd: budget.aiMonthlyLimitUsd,
        };
        map[subjectId] = mapping;
        await writeIdentityMap(ctx, map);

        // Only arm billing/trial state for a genuinely new company. This
        // subjectId's own identity-map entry was missing (handled above,
        // separately, for the common re-auth case), but the host can still
        // reuse an existing company here (wiped/remapped identity state) --
        // resetting the trial window on that path would let a client
        // repeatedly clear its local subjectId mapping to get an indefinite
        // trial reset with zero data loss.
        if (isNewCompany) {
          if (billingExempt) {
            await initializeExemptBillingState(ctx, company.id);
            void syncOuBudgetBestEffort(ctx, company.id, EXEMPT_BUDGETS.aiMonthlyLimitUsd);
          } else {
            // Persist 7-day trial window so GET /billing/status can sync Proxy UsagePeriod.
            await initializeTrialBillingState(ctx, company.id, subscriptionTier);
          }
        }

        return {
          status: isNewCompany ? 201 : 200,
          body: {
            ...mapping,
            billingExempt,
            isNewCompany,
            budgetPolicySynced: true,
          },
        };
      }

      case "list-approvals": {
        const userId = requireBoardUser(input);
        const pending = await ctx.issues.listPendingInteractions(input.companyId, {
          assigneeUserId: userId,
        });
        return { body: pending };
      }

      case "accept-approval": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const issueId = stringField(body.issueId);
        if (!issueId) return { status: 400, body: { error: "issueId is required" } };
        const accepted = await ctx.issues.acceptInteraction(
          issueId,
          input.params.interactionId,
          {
            selectedClientKeys: Array.isArray(body.selectedClientKeys) ? body.selectedClientKeys : undefined,
            selectedOptionIds: Array.isArray(body.selectedOptionIds) ? body.selectedOptionIds : undefined,
          },
          input.companyId,
          { actorUserId: userId },
        );
        return { body: accepted };
      }

      case "reject-approval": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const issueId = stringField(body.issueId);
        if (!issueId) return { status: 400, body: { error: "issueId is required" } };
        const rejected = await ctx.issues.rejectInteraction(
          issueId,
          input.params.interactionId,
          { reason: stringField(body.reason) ?? undefined },
          input.companyId,
          { actorUserId: userId },
        );
        return { body: rejected };
      }

      case "respond-approval": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const issueId = stringField(body.issueId);
        if (!issueId) return { status: 400, body: { error: "issueId is required" } };
        if (!Array.isArray(body.answers)) return { status: 400, body: { error: "answers is required" } };
        const responded = await ctx.issues.respondInteraction(
          issueId,
          input.params.interactionId,
          {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            answers: body.answers as any,
            summaryMarkdown: stringField(body.summaryMarkdown),
          },
          input.companyId,
          { actorUserId: userId },
        );
        return { body: responded };
      }

      case "respond-with-grant": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const issueId = stringField(body.issueId);
        const deviceId = stringField(body.deviceId);
        const signature = stringField(body.signature);
        const requestBody = isPlainRecord(body.request) ? body.request : null;
        if (!issueId || !deviceId || !signature || !requestBody) {
          return { status: 400, body: { error: "issueId, deviceId, signature, and request are all required" } };
        }

        const interactionId = input.params.interactionId;
        const requestInteractionId = stringField(requestBody.interactionId);
        if (requestInteractionId !== interactionId) {
          return { status: 400, body: { error: "request.interactionId must match the interaction being responded to" } };
        }
        const requestProfileId = stringField(requestBody.profileId);
        const requestSiteBindingIds = stringArrayField(requestBody.siteBindingIds);
        const requestNonce = stringField(requestBody.nonce);
        const requestSignedAt = stringField(requestBody.signedAt);
        const requestAllowedRuntimeRegion = stringField(requestBody.allowedRuntimeRegion);
        // PRESENT malformed caps must 400; absent/empty is filled from presented
        // scope after the interaction is loaded (never mint [] for Nest spend).
        if (requestBody.allowedCapabilities !== undefined && stringArrayField(requestBody.allowedCapabilities) === null) {
          return { status: 400, body: { error: "request.allowedCapabilities must be an array of non-empty strings" } };
        }
        const requestAllowedCapabilitiesRaw = stringArrayField(requestBody.allowedCapabilities);
        if (!requestProfileId || !requestSiteBindingIds || requestSiteBindingIds.length === 0 || !requestNonce || !requestSignedAt) {
          return { status: 400, body: { error: "request.profileId, siteBindingIds, nonce, and signedAt are required" } };
        }
        // SEC-DEC-712: pass through the optional grant-class pair when the
        // device sent one (post-PR-C phones sign `type`/`v` inside the request
        // bytes) — dropping the fields here would break the device signature,
        // which covers them. Structural enum/integer validation only (mirrors
        // Nest's parse discipline, fail closed on unknown values); the
        // hydration/v1 class assertion and all-or-nothing pairing live at the
        // issuance seam (buildHydrationGrant), after signature verification.
        const requestType = requestBody.type;
        if (requestType !== undefined && !isHydrationGrantTypeValue(requestType)) {
          return { status: 400, body: { error: "request.type must be one of hydration | federated_cred | cli_cred when present" } };
        }
        const requestV = requestBody.v;
        if (requestV !== undefined && !(typeof requestV === "number" && Number.isInteger(requestV))) {
          return { status: 400, body: { error: "request.v must be an integer when present" } };
        }

        // Revocation first: never touch key material or the interaction for a reported-lost device.
        if (await isDeviceRevoked(ctx, input.companyId, deviceId)) {
          return { status: 403, body: { error: "This device has been reported lost and can no longer submit grants" } };
        }

        const ownDevices = await readDevices(ctx, input.companyId, userId);
        const device = ownDevices.find((candidate) => candidate.deviceId === deviceId);
        if (!device || !device.publicKeyPem) {
          return { status: 400, body: { error: "Device is not registered with a signing key" } };
        }

        // Re-fetched fresh on every call (not cached from an earlier read in
        // this request), and filtered to "pending" by listPendingInteractions
        // itself -- an interaction already resolved by a prior respond-with-grant
        // call (or accepted/rejected through any other path) no longer appears
        // here, so a resubmission 404s instead of double-issuing a grant.
        const pending = await ctx.issues.listPendingInteractions(input.companyId, { assigneeUserId: userId });
        const interaction = pending.find((candidate) => candidate.id === interactionId && candidate.issueId === issueId);
        if (!interaction || interaction.kind !== "request_confirmation" || interaction.payload.actionType !== "browser_takeover") {
          return { status: 404, body: { error: "No pending browser-takeover interaction found for this issue/interaction id" } };
        }
        const { payload } = interaction;
        if (!payload.hydrationReason || !payload.riskTier || !payload.profileId) {
          return { status: 500, body: { error: "Interaction is missing required hydration fields" } };
        }
        let presentedBindings = Array.isArray(payload.siteBindingIds)
          ? payload.siteBindingIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          : [];
        const hostRaw = typeof payload.host === "string" ? payload.host.trim() : "";
        const host = hostRaw ? normalizeHydrationGrantHost(hostRaw) : null;
        // Belt-and-suspenders: host-only rows (pre-transform or non-browser-access
        // create) get a temporary FQDN slug so Nest parse + Face ID scope still work.
        if (presentedBindings.length === 0 && host) {
          const slug = hostToSiteBindingSlug(host);
          if (slug) presentedBindings = [slug];
        }
        if (presentedBindings.length === 0) {
          return { status: 500, body: { error: "Interaction is missing siteBindingIds or a valid host" } };
        }
        if (hostRaw && !host) {
          return { status: 500, body: { error: "Interaction host must be a hostname (e.g. drive.google.com)" } };
        }

        const presentedCapabilities =
          Array.isArray(payload.allowedCapabilities) && payload.allowedCapabilities.length > 0
            ? payload.allowedCapabilities.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : ["navigate"];
        const presented: PresentedHydrationScope = {
          profileId: payload.profileId,
          siteBindingIds: presentedBindings,
          allowedRuntimeRegion: payload.allowedRuntimeRegion ?? null,
          allowedCapabilities: presentedCapabilities,
          // Gate C: Face ID grant stamps claims.host from the approved interaction.
          ...(host ? { host } : {}),
        };

        const grantRequest: HydrationGrantRequest = {
          interactionId,
          profileId: requestProfileId,
          siteBindingIds: requestSiteBindingIds,
          allowedRuntimeRegion: requestAllowedRuntimeRegion,
          allowedCapabilities:
            requestAllowedCapabilitiesRaw && requestAllowedCapabilitiesRaw.length > 0
              ? requestAllowedCapabilitiesRaw
              : presentedCapabilities,
          nonce: requestNonce,
          signedAt: requestSignedAt,
          ...(requestType !== undefined ? { type: requestType } : {}),
          ...(requestV !== undefined ? { v: requestV } : {}),
        };

        // SEC-DEC-707 freeze claims for Nest Phase 2 consume: applicationClientId
        // from plugin config, runtime subject from request body, issuerMac via
        // PAPERCLIP_HYDRATION_GRANT_HMAC_KEY. Fail closed rather than emit a
        // bare grant Nest would reject.
        const pluginConfig = (await ctx.config.get()) as PhantomPluginConfig | null;
        const applicationClientId = pluginConfig?.applicationClientId?.trim() ?? "";
        const hmacKey = getPaperclipHydrationGrantHmacKey();
        const browserRuntimeId = stringField(body.browserRuntimeId);
        const executionId = stringField(body.executionId);
        if (!applicationClientId || !hmacKey) {
          return {
            status: 503,
            body: {
              error: `HydrationGrant issuer is not configured (plugin applicationClientId and ${PAPERCLIP_HYDRATION_GRANT_HMAC_ENV} are required)`,
            },
          };
        }
        if (!browserRuntimeId && !executionId) {
          return {
            status: 400,
            body: { error: "browserRuntimeId or executionId is required for HydrationGrant freeze claims" },
          };
        }

        // Single call site chaining verify -> build: structurally impossible
        // to reach a constructed grant without the signature having verified
        // first (see hydration-grant.ts's doc comment on this function).
        const built = verifyAndBuildHydrationGrant({
          request: grantRequest,
          signature,
          publicKeyPem: device.publicKeyPem,
          deviceId,
          companyId: input.companyId,
          projectId: interaction.projectId ?? null,
          presented,
          riskTier: payload.riskTier,
          policyVersion: HYDRATION_GRANT_POLICY_VERSION,
          applicationClientId,
          browserRuntimeId,
          executionId,
          allowedOperation: HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
          hmacKey,
        });
        if (!built.ok) {
          const status =
            built.reason === "invalid_signature"
              ? 401
              : built.reason === "issuer_misconfigured"
                ? 503
                : 400;
          return { status, body: { error: built.error } };
        }

        // The CAS in acceptRequestConfirmation (issue-thread-interactions.ts)
        // is the final backstop against a race with a concurrent resolution
        // of this same interaction between the listPendingInteractions read
        // above and this call -- it throws on conflict, which propagates and
        // aborts this request before any grant is returned to the caller.
        // Lane E / P6: persist the issued grant on the interaction result so
        // the continuation wake can attachHydrationGrantRunMetadata onto
        // run-task context. ≠ readyForRealSite · ≠ Drive login complete.
        await ctx.issues.acceptInteraction(issueId, interactionId, {}, input.companyId, {
          actorUserId: userId,
          hydrationGrant: built.grant,
        });

        return { body: { grant: built.grant } };
      }

      case "list-devices": {
        const userId = requireBoardUser(input);
        const devices = await readDevices(ctx, input.companyId, userId);
        const summaries = await Promise.all(devices.map(async (device) => {
          const revocation = await readRevocation(ctx, input.companyId, device.deviceId);
          return {
            deviceId: device.deviceId,
            platform: device.platform,
            enabled: device.enabled,
            appVersion: device.appVersion,
            registeredAt: device.registeredAt,
            lastSeenAt: device.lastSeenAt,
            // Presence, not the PEM itself -- the UI only needs to know
            // whether this device can sign grants, never the key material.
            hasSigningKey: Boolean(device.publicKeyPem),
            revoked: revocation.revoked,
            revokedAt: revocation.revokedAt,
          };
        }));
        return { body: summaries };
      }

      case "register-device": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const deviceId = stringField(body.deviceId);
        const expoPushToken = stringField(body.expoPushToken);
        const platform = body.platform === "ios" || body.platform === "android" ? body.platform : null;
        if (!deviceId || !expoPushToken || !platform) {
          return { status: 400, body: { error: "deviceId, expoPushToken, and platform (ios|android) are required" } };
        }
        const publicKeyPem = stringField(body.publicKeyPem);
        const keyAlgorithm = stringField(body.keyAlgorithm);
        // Require both-or-neither: a lone keyAlgorithm with no publicKeyPem would
        // otherwise silently overwrite the stored algorithm against an unrelated
        // (or absent) key, which matters as soon as a second algorithm ever exists.
        if ((publicKeyPem && !keyAlgorithm) || (keyAlgorithm && !publicKeyPem)) {
          return { status: 400, body: { error: "publicKeyPem and keyAlgorithm must both be provided together" } };
        }
        if (keyAlgorithm && !isDeviceSigningKeyAlgorithm(keyAlgorithm)) {
          return { status: 400, body: { error: `keyAlgorithm must be one of: ${DEVICE_SIGNING_KEY_ALGORITHMS.join(", ")}` } };
        }
        // deviceId is a client-supplied string with no inherent uniqueness
        // guarantee -- without this check, one user could register another
        // user's known/guessed deviceId and later report it lost, defeating
        // report-lost-device's "only your own device" authorization.
        const existingOwner = await readDeviceOwner(ctx, input.companyId, deviceId);
        if (existingOwner && existingOwner !== userId) {
          return { status: 409, body: { error: "This device is already registered to a different user" } };
        }
        const now = new Date().toISOString();
        const existing = await readDevices(ctx, input.companyId, userId);
        const existingDevice = existing.find((device) => device.deviceId === deviceId);
        const withoutThisDevice = existing.filter((device) => device.deviceId !== deviceId);
        const record: DeviceRecord = {
          deviceId,
          platform,
          expoPushToken,
          enabled: true,
          appVersion: stringField(body.appVersion),
          registeredAt: existingDevice?.registeredAt ?? now,
          lastSeenAt: now,
          // A call that only refreshes the push token (no key material in this
          // request) must not wipe out a signing key registered by an earlier call.
          publicKeyPem: publicKeyPem ?? existingDevice?.publicKeyPem ?? null,
          keyAlgorithm: (keyAlgorithm as DeviceSigningKeyAlgorithm | null) ?? existingDevice?.keyAlgorithm ?? null,
        };
        await claimDeviceOwner(ctx, input.companyId, deviceId, userId);
        await writeDevices(ctx, input.companyId, userId, [...withoutThisDevice, record]);
        return { status: 201, body: record };
      }

      case "unregister-device": {
        const userId = requireBoardUser(input);
        const deviceId = input.params.deviceId;
        const existing = await readDevices(ctx, input.companyId, userId);
        const remaining = existing.filter((device) => device.deviceId !== deviceId);
        await writeDevices(ctx, input.companyId, userId, remaining);
        return { status: 204 };
      }

      case "report-lost-device": {
        const userId = requireBoardUser(input);
        const deviceId = input.params.deviceId;
        // Authorization boundary: a board user can only revoke a device
        // already registered to themselves -- not an arbitrary deviceId
        // belonging to someone else in the same company.
        const ownDevices = await readDevices(ctx, input.companyId, userId);
        const device = ownDevices.find((candidate) => candidate.deviceId === deviceId);
        if (!device) {
          return { status: 404, body: { error: "Device not found for this user" } };
        }
        const record: DeviceRevocationRecord = {
          deviceId,
          revoked: true,
          revokedAt: new Date().toISOString(),
          reportedByUserId: userId,
        };
        await writeRevocation(ctx, input.companyId, record);
        return { body: record };
      }

      case "get-notification-preferences": {
        const userId = requireBoardUser(input);
        const preferences = await readPreferences(ctx, input.companyId, userId);
        return { body: preferences };
      }

      case "update-notification-preferences": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const current = await readPreferences(ctx, input.companyId, userId);
        const next = { ...current };
        for (const key of NOTIFICATION_CATEGORY_KEYS) {
          if (typeof body[key] === "boolean") next[key] = body[key] as boolean;
        }
        await writePreferences(ctx, input.companyId, userId, next);
        return { body: next };
      }

      case "list-activity": {
        requireBoardUser(input);
        const entityType = typeof input.query.entityType === "string" ? input.query.entityType : undefined;
        const entityId = typeof input.query.entityId === "string" ? input.query.entityId : undefined;
        const limit = typeof input.query.limit === "string" ? Number(input.query.limit) : undefined;
        const entries = await ctx.activity.list({
          companyId: input.companyId,
          entityType,
          entityId,
          limit,
        });
        return { body: entries };
      }

      case "list-organization": {
        const userId = requireBoardUser(input);
        const projects = await ctx.projects.list({ companyId: input.companyId, limit: 200 });
        const groups = await Promise.all(projects.map(async (project) => {
          const issues = await ctx.issues.list({
            companyId: input.companyId,
            projectId: project.id,
            viewerUserId: userId,
            limit: 500,
          });
          const agentIds = Array.from(new Set(
            issues.map((issue) => issue.assigneeAgentId).filter((id): id is string => Boolean(id)),
          ));
          const agentRecords = await Promise.all(agentIds.map((agentId) => ctx.agents.get(agentId, input.companyId)));
          return {
            projectId: project.id,
            projectName: project.name,
            agents: agentRecords
              .filter((agent): agent is NonNullable<typeof agent> => agent !== null)
              .map((agent) => ({ id: agent.id, name: agent.name, role: agent.role, status: agent.status })),
          };
        }));
        // Issue-derived rosters omit capability-staffed specialists (e.g. Wiki Maintainer)
        // until a routine creates an assigned issue. Merge the full company agent list.
        const listedIds = new Set(
          groups.flatMap((group) => group.agents.map((agent) => agent.id)),
        );
        const allAgents = await ctx.agents.list({ companyId: input.companyId, limit: 200 });
        const unlisted = allAgents
          .filter((agent) =>
            !listedIds.has(agent.id)
            && agent.status !== "terminated"
            && agent.status !== "pending_approval"
          )
          .map((agent) => ({
            id: agent.id,
            name: agent.name,
            role: agent.role,
            status: agent.status,
          }));
        if (unlisted.length > 0) {
          groups.push({
            projectId: "__company_roster__",
            projectName: "Company",
            agents: unlisted,
          });
        }
        return { body: groups };
      }

      case "list-projects": {
        const userId = requireBoardUser(input);
        const projects = await ctx.projects.list({ companyId: input.companyId, limit: 200 });
        const issues = await ctx.issues.list({
          companyId: input.companyId,
          viewerUserId: userId,
          limit: 500,
        });
        const issueIdsByProject = new Map<string, string[]>();
        for (const issue of issues) {
          if (!issue.projectId) continue;
          const list = issueIdsByProject.get(issue.projectId) ?? [];
          list.push(issue.id);
          issueIdsByProject.set(issue.projectId, list);
        }
        return {
          body: projects.map((project) => ({
            id: project.id,
            name: project.name,
            summary: project.description?.trim() || "",
            description: project.description?.trim() || "",
            statusLabel: project.status,
            companyId: project.companyId,
            owner: "",
            visibility: "private" as const,
            issueIds: issueIdsByProject.get(project.id) ?? [],
            spentUsd: 0,
            budgetUsd: 0,
            archivedAt: project.archivedAt ?? null,
          })),
        };
      }

      case "list-issues": {
        const userId = requireBoardUser(input);
        const projectId =
          typeof input.query.projectId === "string" && input.query.projectId.trim().length > 0
            ? input.query.projectId.trim()
            : undefined;
        const issues = await ctx.issues.list({
          companyId: input.companyId,
          projectId,
          viewerUserId: userId,
          limit: 500,
        });
        return {
          body: issues.map((issue) => {
            const stage =
              issue.status === "done" || issue.status === "cancelled"
                ? 2
                : issue.status === "in_progress" || issue.status === "in_review"
                  ? 1
                  : 0;
            const createdByCompanyId =
              typeof (issue as { createdByCompanyId?: unknown }).createdByCompanyId === "string"
                ? (issue as { createdByCompanyId: string }).createdByCompanyId
                : issue.companyId;
            const executionCompanyId =
              typeof (issue as { executionCompanyId?: unknown }).executionCompanyId === "string"
                ? (issue as { executionCompanyId: string }).executionCompanyId
                : issue.companyId;
            return {
              id: issue.id,
              identifier: issue.identifier ?? issue.id.slice(0, 8),
              title: issue.title,
              description: issue.description?.trim() || "",
              projectId: issue.projectId ?? "",
              createdByCompanyId,
              executionCompanyId,
              createdByUserId: issue.createdByUserId ?? undefined,
              owner: "",
              ownerInitial: "",
              stage,
              etaLabel: "",
              primaryType: issue.priority ?? "task",
              blocked: issue.status === "blocked",
            };
          }),
        };
      }

      case "mint-browser-session-viewer": {
        requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const profileId = stringField(body.profileId);
        const host = stringField(body.host);
        const siteBindingIds = stringArrayField(body.siteBindingIds);
        if (!profileId || !host || !siteBindingIds || siteBindingIds.length === 0) {
          return {
            status: 400,
            body: { error: "profileId, host, and siteBindingIds are required" },
          };
        }
        const sessionId = input.params.sessionId;
        if (!sessionId) {
          return { status: 400, body: { error: "sessionId is required" } };
        }
        const viewer = await mintBrowserSessionViewer(ctx, sessionId, {
          companyId: input.companyId,
          profileId,
          host,
          siteBindingIds,
          publicBaseUrl: stringField(body.publicBaseUrl) ?? undefined,
          startUrl: stringField(body.startUrl) ?? undefined,
        });
        return { body: viewer };
      }

      case "create-provider-connection": {
        const userId = requireBoardUser(input);
        const body = isPlainRecord(input.body) ? input.body : {};
        const provider = stringField(body.provider);
        if (provider !== "anthropic" && provider !== "openai") {
          return { status: 400, body: { error: "provider must be anthropic or openai" } };
        }
        // Entitlement is enforced BEFORE any control-plane call: the operator
        // kill switch beats even a Creator (billingExempt) account.
        const billingExempt = isActorBillingExempt({ email: input.actor.email, subjectId: userId });
        if (!hasProviderSignInEntitlement({ providerSignIn: readProviderSignInCapability(), billingExempt })) {
          return {
            status: 403,
            body: { error: "Provider sign-in is not enabled for this account.", code: "PROVIDER_SIGN_IN_REQUIRED" },
          };
        }
        try {
          const connection = await ctx.providerConnections.createConnection({
            companyId: input.companyId,
            ownerUserId: userId,
            provider,
          });
          return { status: 201, body: connection };
        } catch (err) {
          return providerConnectionErrorResponse(err);
        }
      }

      case "start-provider-auth-session": {
        const userId = requireBoardUser(input);
        try {
          const result = await ctx.providerConnections.startAuthenticationSession({
            companyId: input.companyId,
            ownerUserId: userId,
            connectionId: input.params.connectionId,
          });
          return { status: 202, body: result.session };
        } catch (err) {
          return providerConnectionErrorResponse(err);
        }
      }

      case "get-provider-auth-session": {
        requireBoardUser(input);
        try {
          const session = await ctx.providerConnections.getSession({
            companyId: input.companyId,
            connectionId: input.params.connectionId,
            sessionId: input.params.sessionId,
          });
          if (!session) return { status: 404, body: { error: "Not found" } };
          return { body: session };
        } catch (err) {
          return providerConnectionErrorResponse(err);
        }
      }

      case "get-active-provider-auth-session": {
        const userId = requireBoardUser(input);
        try {
          const session = await ctx.providerConnections.getActiveSession({
            companyId: input.companyId,
            ownerUserId: userId,
          });
          return { body: session };
        } catch (err) {
          return providerConnectionErrorResponse(err);
        }
      }

      case "cancel-provider-auth-session": {
        requireBoardUser(input);
        try {
          const session = await ctx.providerConnections.cancelSession({
            companyId: input.companyId,
            connectionId: input.params.connectionId,
            sessionId: input.params.sessionId,
          });
          return { body: session };
        } catch (err) {
          return providerConnectionErrorResponse(err);
        }
      }

      case "billing-status": {
        requireBoardUser(input);
        return handleBillingStatus(ctx, input, updateIdentityMapTier);
      }

      case "billing-catalog": {
        requireBoardUser(input);
        return handleBillingCatalog(ctx, input);
      }

      case "billing-checkout": {
        requireBoardUser(input);
        return handleBillingCheckout(ctx, input);
      }

      case "billing-portal": {
        requireBoardUser(input);
        return handleBillingPortal(ctx, input);
      }

      case "billing-change-plan": {
        requireBoardUser(input);
        return handleBillingChangePlan(ctx, input);
      }

      default:
        return { status: 404, body: { error: `Unknown route: ${input.routeKey}` } };
    }
  },

  async onWebhook(input) {
    const ctx = requireCtx();
    await handleStripeWebhook(ctx, input, updateIdentityMapTier);
  },

  async onHealth() {
    return { status: "ok", message: "phantomagent.plugin-paperclip worker is running" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
