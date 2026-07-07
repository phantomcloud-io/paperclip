import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  companyMemberships,
  heartbeatRuns,
} from "@paperclipai/db";
import type { QaBoardSessionBridgeRequest, QaBoardSessionBridgeResponse } from "@paperclipai/shared";
import { forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import { boardAuthService } from "./board-auth.js";
import { instanceSettingsService } from "./instance-settings.js";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "scheduled_retry"]);
const RECENTLY_ACTIVE_RUN_MS = 15 * 60 * 1000;
const DEFAULT_BRIDGE_TTL_SECONDS = 60 * 60;
const MAX_BRIDGE_TTL_SECONDS = 2 * 60 * 60;

export type QaBoardSessionBridgeCaller = {
  agentId: string;
  companyId: string;
  runId: string | null;
  source: "agent_jwt" | "agent_key";
  keyScopeKind?: string;
};

function parsePositiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function bridgeTtlMs() {
  const seconds = Math.min(
    parsePositiveInt(process.env.PAPERCLIP_QA_BOARD_SESSION_BRIDGE_TTL_SECONDS, DEFAULT_BRIDGE_TTL_SECONDS),
    MAX_BRIDGE_TTL_SECONDS,
  );
  return seconds * 1000;
}

function isRunActiveOrRecent(run: {
  status: string;
  finishedAt: Date | null;
  updatedAt: Date;
}): boolean {
  if (ACTIVE_RUN_STATUSES.has(run.status)) return true;
  const end = run.finishedAt ?? run.updatedAt;
  return Date.now() - end.getTime() <= RECENTLY_ACTIVE_RUN_MS;
}

export function qaBoardSessionBridgeService(db: Db) {
  const boardAuth = boardAuthService(db);
  const instanceSettings = instanceSettingsService(db);

  return {
    issueBoardSessionToken: async (
      input: QaBoardSessionBridgeRequest,
      caller: QaBoardSessionBridgeCaller,
    ): Promise<QaBoardSessionBridgeResponse> => {
      const experimental = await instanceSettings.getExperimental();
      if (!experimental.enableQaBoardSessionBridge) {
        throw forbidden("QA board session bridge is not enabled");
      }

      if (!caller.agentId || !caller.companyId) {
        throw unauthorized("Run-scoped agent credential required");
      }
      if (!caller.runId) {
        throw forbidden("X-Paperclip-Run-Id is required");
      }
      if (caller.keyScopeKind === "task_bridge") {
        throw forbidden("Task bridge keys cannot mint QA board session tokens");
      }

      const allowlist = experimental.qaBoardSessionBridgeMemberUserIds ?? [];
      if (allowlist.length === 0) {
        throw unprocessable("QA board session bridge member allowlist is not configured");
      }
      if (!allowlist.includes(input.memberUserId)) {
        throw forbidden("memberUserId is not allowlisted for QA board session bridge");
      }

      const agent = await db
        .select({ id: agents.id, companyId: agents.companyId, role: agents.role, status: agents.status })
        .from(agents)
        .where(and(eq(agents.id, caller.agentId), eq(agents.companyId, caller.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) throw notFound("Agent not found");
      if (agent.status === "terminated" || agent.status === "pending_approval") {
        throw forbidden("Agent is not active");
      }
      if (agent.role !== "qa") {
        throw forbidden("Only QA agents may mint board session bridge tokens");
      }

      const run = await db
        .select({
          id: heartbeatRuns.id,
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          finishedAt: heartbeatRuns.finishedAt,
          updatedAt: heartbeatRuns.updatedAt,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, caller.runId),
            eq(heartbeatRuns.companyId, caller.companyId),
            eq(heartbeatRuns.agentId, caller.agentId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!run || !isRunActiveOrRecent(run)) {
        throw forbidden("Run is not active for this agent and company");
      }

      const membership = await db
        .select({
          companyId: companyMemberships.companyId,
          status: companyMemberships.status,
        })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, caller.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, input.memberUserId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!membership) {
        throw forbidden("memberUserId is not an active member of this company");
      }

      const memberUser = await db
        .select({ id: authUsers.id, email: authUsers.email })
        .from(authUsers)
        .where(eq(authUsers.id, input.memberUserId))
        .then((rows) => rows[0] ?? null);
      if (!memberUser) throw notFound("Member user not found");

      const expiresAt = new Date(Date.now() + bridgeTtlMs());
      const key = await boardAuth.createNamedBoardApiKey({
        userId: memberUser.id,
        name: `qa-bridge:${caller.runId.slice(0, 8)}:${memberUser.id.slice(0, 8)}`,
        expiresAt,
      });

      return {
        boardSessionToken: key.token,
        expiresAt: key.expiresAt?.toISOString() ?? expiresAt.toISOString(),
        memberUserId: memberUser.id,
        memberUserEmail: memberUser.email ?? null,
        companyId: caller.companyId,
        runId: caller.runId,
      };
    },
  };
}
