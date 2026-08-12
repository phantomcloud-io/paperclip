import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
export const PLUGIN_ID = "phantomagent.plugin-paperclip";
const PLUGIN_VERSION = "0.1.0";

/**
 * Everything Proxy/proxy-mobile-specific: a Proxy-authenticated approvals API
 * (`auth: "proxy"` — board session or company-scoped Proxy plugin JWT) over
 * Paperclip's existing issue-thread interactions, plus plugin-owned
 * device-registration and notification-preference state. Bootstrap stays
 * `auth: "board"` (pre-membership). No new Paperclip core concepts, no core
 * REST routes, no UI slots. Uninstalling this plugin removes all of it without
 * touching how core interactions behave.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Phantom Agent — Proxy Mobile Approvals",
  description: "Proxy-authenticated approvals API for proxy-mobile, built on Paperclip's existing issue-thread interactions.",
  author: "Phantom Agent",
  categories: ["connector"],
  capabilities: [
    "api.routes.register",
    "companies.bootstrap",
    "companies.read",
    "companies.update",
    "issue.interactions.read",
    "issue.interactions.resolve",
    "provider.connections.manage",
    "issues.read",
    "projects.read",
    "agents.read",
    "plugin.state.read",
    "plugin.state.write",
    "events.subscribe",
    "activity.log.write",
    "activity.read",
    "http.outbound",
    "webhooks.receive",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  webhooks: [
    {
      endpointKey: "stripe",
      displayName: "Stripe Billing",
      description: "Stripe Checkout / Subscription webhooks that sync Proxy subscriptionTier.",
    },
  ],
  apiRoutes: [
    {
      routeKey: "bootstrap-company",
      method: "POST",
      path: "/companies/bootstrap",
      auth: "board",
      capability: "api.routes.register",
      // No companyResolution — pre-membership onboarding for Proxy SSO subjects.
    },
    {
      routeKey: "list-approvals",
      method: "GET",
      path: "/approvals",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "accept-approval",
      method: "POST",
      path: "/approvals/:interactionId/accept",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "reject-approval",
      method: "POST",
      path: "/approvals/:interactionId/reject",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "respond-approval",
      method: "POST",
      path: "/approvals/:interactionId/respond",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "list-devices",
      method: "GET",
      path: "/devices",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "unregister-device",
      method: "DELETE",
      path: "/devices/:deviceId",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "respond-with-grant",
      method: "POST",
      path: "/approvals/:interactionId/respond-with-grant",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "report-lost-device",
      method: "POST",
      path: "/devices/:deviceId/report-lost",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "get-notification-preferences",
      method: "GET",
      path: "/notification-preferences",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "update-notification-preferences",
      method: "PATCH",
      path: "/notification-preferences",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "list-activity",
      method: "GET",
      path: "/activity",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-projects",
      method: "GET",
      path: "/projects",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-issues",
      method: "GET",
      path: "/issues",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-organization",
      method: "GET",
      path: "/organization",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "mint-browser-session-viewer",
      method: "POST",
      path: "/browser-sessions/:sessionId/viewer",
      auth: "proxy",
      capability: "api.routes.register",
      // Must resolve from the session's own row, not a client-supplied
      // companyId -- otherwise a caller can pass a companyId they legitimately
      // belong to alongside a sessionId belonging to a different company and
      // mint a viewer token for someone else's live browser session.
      companyResolution: { from: "browserSession", param: "sessionId" },
    },
    {
      routeKey: "create-provider-connection",
      method: "POST",
      path: "/provider-connections",
      auth: "proxy",
      capability: "api.routes.register",
      // Server-derived company from the authenticated actor: no companyId ever
      // rides the provider sign-in request body or query.
      companyResolution: { from: "actorCompany" },
    },
    {
      routeKey: "start-provider-auth-session",
      method: "POST",
      path: "/provider-connections/:connectionId/authentication-sessions",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "actorCompany" },
    },
    {
      routeKey: "get-provider-auth-session",
      method: "GET",
      path: "/provider-connections/:connectionId/authentication-sessions/:sessionId",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "actorCompany" },
    },
    {
      routeKey: "get-active-provider-auth-session",
      method: "GET",
      path: "/provider-connections/authentication-sessions/active",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "actorCompany" },
    },
    {
      routeKey: "cancel-provider-auth-session",
      method: "POST",
      path: "/provider-connections/:connectionId/authentication-sessions/:sessionId/cancel",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "actorCompany" },
    },
    {
      routeKey: "billing-status",
      method: "GET",
      path: "/billing/status",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "billing-catalog",
      method: "GET",
      path: "/billing/catalog",
      auth: "proxy",
      capability: "api.routes.register",
      // Payload is company-agnostic; companyId only satisfies proxy membership auth.
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "billing-checkout",
      method: "POST",
      path: "/billing/checkout",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "billing-portal",
      method: "POST",
      path: "/billing/portal",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "billing-change-plan",
      method: "POST",
      path: "/billing/change-plan",
      auth: "proxy",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
  ],
};

export default manifest;
