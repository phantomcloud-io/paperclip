import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

/**
 * Stable plugin ID used by host registration and namespacing.
 */
export const PLUGIN_ID = "paperclipai.plugin-proxy-coordination";
const PLUGIN_VERSION = "0.1.0";

export const TOOL_NAMES = {
  assignWork: "assign_work",
  listMyReportsStatus: "list_my_reports_status",
} as const;

/**
 * Delegation and reporting tools for the Proxy coordinator agent (and any
 * other agent this plugin is installed for — see worker.ts for the
 * visibility caveat).
 *
 * Built entirely on existing Paperclip domain APIs: `ctx.issues.create` for
 * assignment (which already runs `assertAssignableAgent()` cycle/status/
 * depth/cross-company checks server-side) and `ctx.issues.list` /
 * `ctx.agents.list` for reporting. No new core concepts, no UI slots.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Proxy Coordination",
  description: "Delegation and reporting tools for the Proxy coordinator agent",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: [
    // Required for ctx.tools.register(...) itself — see
    // plugin-capability-validator.ts FEATURE_CAPABILITIES["tools"].
    "agent.tools.register",
    // Required for ctx.issues.create(...) in assign_work.
    "issues.create",
    // Required for ctx.issues.list(...) in list_my_reports_status.
    "issues.read",
    // Required for ctx.agents.list(...) in list_my_reports_status.
    "agents.read",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  tools: [
    {
      name: TOOL_NAMES.assignWork,
      displayName: "Assign Work",
      description: "Delegate a piece of work to another agent by creating an issue assigned to them. Assignment validity (cycles, status, depth, cross-company) is enforced by the host.",
      parametersSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "ID of the agent to assign the work to.",
          },
          title: {
            type: "string",
            description: "Short title describing the work.",
          },
          description: {
            type: "string",
            description: "Optional detailed description of the work.",
          },
          projectId: {
            type: "string",
            description: "Optional project to file the issue under. Defaults to the calling agent's current project.",
          },
        },
        required: ["agentId", "title"],
      },
    },
    {
      name: TOOL_NAMES.listMyReportsStatus,
      displayName: "List My Reports' Status",
      description: "Summarize the calling agent's direct reports (per the org chart `reportsTo` field) and the status of issues currently assigned to each of them.",
      parametersSchema: {
        type: "object",
        properties: {},
      },
    },
  ],
};

export default manifest;
