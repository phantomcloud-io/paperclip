import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
export const PLUGIN_ID = "phantomagent.plugin-paperclip";
const PLUGIN_VERSION = "0.1.0";

/**
 * Everything Proxy/proxy-mobile-specific: a board-authenticated approvals API
 * over Paperclip's existing issue-thread interactions, plus plugin-owned
 * device-registration and notification-preference state. No new Paperclip
 * core concepts, no core REST routes, no UI slots. Uninstalling this plugin
 * removes all of it without touching how core interactions behave.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Phantom Agent — Proxy Mobile Approvals",
  description: "Board-authenticated approvals API for proxy-mobile, built on Paperclip's existing issue-thread interactions.",
  author: "Phantom Agent",
  categories: ["connector"],
  capabilities: [
    "api.routes.register",
    "companies.bootstrap",
    "issue.interactions.read",
    "issue.interactions.resolve",
    "issues.read",
    "projects.read",
    "agents.read",
    "plugin.state.read",
    "plugin.state.write",
    "events.subscribe",
    "activity.log.write",
    "activity.read",
    "http.outbound",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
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
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "accept-approval",
      method: "POST",
      path: "/approvals/:interactionId/accept",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "reject-approval",
      method: "POST",
      path: "/approvals/:interactionId/reject",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "respond-approval",
      method: "POST",
      path: "/approvals/:interactionId/respond",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "list-devices",
      method: "GET",
      path: "/devices",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "register-device",
      method: "POST",
      path: "/devices",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "unregister-device",
      method: "DELETE",
      path: "/devices/:deviceId",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "respond-with-grant",
      method: "POST",
      path: "/approvals/:interactionId/respond-with-grant",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "report-lost-device",
      method: "POST",
      path: "/devices/:deviceId/report-lost",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "get-notification-preferences",
      method: "GET",
      path: "/notification-preferences",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "update-notification-preferences",
      method: "PATCH",
      path: "/notification-preferences",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      routeKey: "list-activity",
      method: "GET",
      path: "/activity",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-projects",
      method: "GET",
      path: "/projects",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-issues",
      method: "GET",
      path: "/issues",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "list-organization",
      method: "GET",
      path: "/organization",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    {
      routeKey: "mint-browser-session-viewer",
      method: "POST",
      path: "/browser-sessions/:sessionId/viewer",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
  ],
};

export default manifest;
