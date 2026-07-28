/**
 * Browser session grant-store — Connected Accounts / Access Browser V1.
 * Metadata list/create/revoke only; Phantom stream gateway stays separate.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { browserSessions } from "@paperclipai/db";
import { badRequest, forbidden, notFound } from "../errors.js";

export type BrowserSessionRow = typeof browserSessions.$inferSelect;

export type BrowserSessionDto = {
  id: string;
  companyId: string;
  userId: string;
  profileId: string;
  siteBindingIds: string[];
  siteLabel: string;
  host: string;
  status: "active" | "revoking" | "revoked";
  contextLabel: string | null;
  expiresAt: string;
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
};

const VISIBLE_STATUSES = ["active", "revoking"] as const;

function parseBindingIds(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function serializeBindingIds(ids: string[]): string {
  return [...new Set(ids.map((s) => s.trim()).filter(Boolean))].sort().join(",");
}

function toDto(row: BrowserSessionRow): BrowserSessionDto {
  return {
    id: row.id,
    companyId: row.companyId,
    userId: row.userId,
    profileId: row.profileId,
    siteBindingIds: parseBindingIds(row.siteBindingIds),
    siteLabel: row.siteLabel,
    host: row.host,
    status: row.status as BrowserSessionDto["status"],
    contextLabel: row.contextLabel ?? null,
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

function defaultExpiresAt(): Date {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
}

export function browserSessionService(db: Db) {
  async function getOrThrow(sessionId: string): Promise<BrowserSessionRow> {
    const row = await db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.id, sessionId))
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Browser session not found");
    return row;
  }

  async function listForCompany(companyId: string): Promise<BrowserSessionDto[]> {
    const rows = await db
      .select()
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.companyId, companyId),
          inArray(browserSessions.status, [...VISIBLE_STATUSES]),
        ),
      )
      .orderBy(browserSessions.lastUsedAt);
    return rows.map(toDto);
  }

  async function findBySite(input: {
    companyId: string;
    profileId?: string;
    host?: string;
    siteLabel?: string;
    siteBindingIds?: string[];
  }): Promise<BrowserSessionDto | null> {
    const rows = await listForCompany(input.companyId);
    const host = input.host?.trim().toLowerCase();
    const label = input.siteLabel?.trim().toLowerCase();
    const binding = input.siteBindingIds?.[0]?.trim();
    const hit = rows.find((s) => {
      if (input.profileId && s.profileId !== input.profileId) return false;
      if (binding && s.siteBindingIds.includes(binding)) return true;
      if (host && s.host.toLowerCase() === host) return true;
      if (label && s.siteLabel.toLowerCase() === label) return true;
      return false;
    });
    return hit ?? null;
  }

  async function upsert(input: {
    companyId: string;
    userId: string;
    profileId: string;
    siteBindingIds: string[];
    siteLabel: string;
    host: string;
    contextLabel?: string | null;
    expiresAt?: Date;
    id?: string;
  }): Promise<BrowserSessionDto> {
    const profileId = input.profileId.trim();
    const siteLabel = input.siteLabel.trim();
    const host = input.host.trim().toLowerCase();
    const siteBindingIds = input.siteBindingIds.map((s) => s.trim()).filter(Boolean);
    if (!profileId || !siteLabel || !host || siteBindingIds.length === 0) {
      throw badRequest("profileId, siteLabel, host, and siteBindingIds are required");
    }

    const bindingKey = serializeBindingIds(siteBindingIds);
    const now = new Date();
    const expiresAt = input.expiresAt ?? defaultExpiresAt();

    if (input.id) {
      const existing = await getOrThrow(input.id);
      if (existing.companyId !== input.companyId) {
        throw forbidden("Session belongs to another company");
      }
      const [updated] = await db
        .update(browserSessions)
        .set({
          profileId,
          siteBindingIds: bindingKey,
          siteLabel,
          host,
          contextLabel: input.contextLabel ?? existing.contextLabel,
          status: "active",
          expiresAt,
          lastUsedAt: now,
          updatedAt: now,
          revokedAt: null,
        })
        .where(eq(browserSessions.id, input.id))
        .returning();
      return toDto(updated!);
    }

    const existing = await db
      .select()
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.companyId, input.companyId),
          eq(browserSessions.profileId, profileId),
          eq(browserSessions.siteBindingIds, bindingKey),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (existing) {
      const [updated] = await db
        .update(browserSessions)
        .set({
          siteLabel,
          host,
          contextLabel: input.contextLabel ?? existing.contextLabel,
          status: "active",
          expiresAt,
          lastUsedAt: now,
          updatedAt: now,
          revokedAt: null,
        })
        .where(eq(browserSessions.id, existing.id))
        .returning();
      return toDto(updated!);
    }

    const [created] = await db
      .insert(browserSessions)
      .values({
        companyId: input.companyId,
        userId: input.userId,
        profileId,
        siteBindingIds: bindingKey,
        siteLabel,
        host,
        contextLabel: input.contextLabel ?? null,
        status: "active",
        expiresAt,
        lastUsedAt: now,
      })
      .returning();
    return toDto(created!);
  }

  async function revokeSession(input: {
    sessionId: string;
    companyId: string;
  }): Promise<BrowserSessionDto> {
    const row = await getOrThrow(input.sessionId);
    if (row.companyId !== input.companyId) {
      throw forbidden("Session belongs to another company");
    }
    if (row.status === "revoked") return toDto(row);

    const now = new Date();
    const [updated] = await db
      .update(browserSessions)
      .set({
        status: "revoked",
        revokedAt: now,
        updatedAt: now,
      })
      .where(eq(browserSessions.id, input.sessionId))
      .returning();
    return toDto(updated!);
  }

  async function revokeProfile(input: {
    companyId: string;
    profileId: string;
  }): Promise<{ revokedCount: number }> {
    const profileId = input.profileId.trim();
    if (!profileId) throw badRequest("profileId is required");

    const now = new Date();
    const updated = await db
      .update(browserSessions)
      .set({
        status: "revoked",
        revokedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(browserSessions.companyId, input.companyId),
          eq(browserSessions.profileId, profileId),
          inArray(browserSessions.status, [...VISIBLE_STATUSES]),
        ),
      )
      .returning({ id: browserSessions.id });

    return { revokedCount: updated.length };
  }

  return {
    listForCompany,
    findBySite,
    upsert,
    revokeSession,
    revokeProfile,
    getOrThrow,
    toDto,
  };
}
