/**
 * Cross-company project grants ("bring your own Proxy").
 * See proxy-mobile docs/SHARED_PROJECTS.md Phase 1.
 *
 * Narrow surface: invite / accept / revoke / leave / list / connections.
 * Never company_join. Workspace/agents/trust/knowledge stay hard-denied.
 */

import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  authUsers,
  companies,
  companyMemberships,
  projectCompanyGrants,
  projects,
} from "@paperclipai/db";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";

export type ProjectCompanyGrantRow = typeof projectCompanyGrants.$inferSelect;

export type ProjectConnection = {
  userId: string;
  companyId: string;
  displayName: string;
  projectIds: string[];
};

export function projectCompanyGrantService(db: Db) {
  async function getProjectOrThrow(projectId: string) {
    const project = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .then((rows) => rows[0] ?? null);
    if (!project) throw notFound("Project not found");
    return project;
  }

  async function getGrantOrThrow(grantId: string) {
    const grant = await db
      .select()
      .from(projectCompanyGrants)
      .where(eq(projectCompanyGrants.id, grantId))
      .then((rows) => rows[0] ?? null);
    if (!grant) throw notFound("Grant not found");
    return grant;
  }

  async function assertInviteeMembership(userId: string, companyId: string) {
    const membership = await db
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!membership) {
      throw badRequest("Invitee must be an active member of the collaborating company");
    }
  }

  async function listForProject(projectId: string): Promise<ProjectCompanyGrantRow[]> {
    await getProjectOrThrow(projectId);
    return db
      .select()
      .from(projectCompanyGrants)
      .where(eq(projectCompanyGrants.projectId, projectId))
      .orderBy(projectCompanyGrants.createdAt);
  }

  /**
   * Owner invites an existing Proxy user (their personal company).
   * Creates/reactivates an **active** grant — Connections / share-sheet pick path.
   * Pending+accept is for first-contact accept flows (separate).
   */
  async function invite(input: {
    projectId: string;
    userId: string;
    grantedToCompanyId: string;
    invitedByUserId: string | null;
    status?: "active" | "pending";
  }): Promise<ProjectCompanyGrantRow> {
    const project = await getProjectOrThrow(input.projectId);
    if (input.grantedToCompanyId === project.companyId) {
      throw badRequest("Cannot grant a project to its owner company");
    }
    if (!input.userId.trim()) throw badRequest("userId is required");
    // Re-validated here, not just in the route: this service is exported
    // (services/index.ts) and callable by anything, not only the one route
    // that currently validates status -- a bad value must never silently
    // become the more-privileged "active" state regardless of caller.
    if (input.status !== undefined && input.status !== "active" && input.status !== "pending") {
      throw badRequest("status must be 'pending' or 'active'");
    }
    await assertInviteeMembership(input.userId, input.grantedToCompanyId);

    const status = input.status ?? "active";
    const existing = await db
      .select()
      .from(projectCompanyGrants)
      .where(
        and(
          eq(projectCompanyGrants.projectId, input.projectId),
          eq(projectCompanyGrants.grantedToCompanyId, input.grantedToCompanyId),
          eq(projectCompanyGrants.userId, input.userId),
        ),
      )
      .then((rows) => rows[0] ?? null);

    if (existing) {
      if (existing.status === "active" && status === "active") {
        throw conflict("Collaborator already has an active grant on this project");
      }
      const [updated] = await db
        .update(projectCompanyGrants)
        .set({
          status,
          role: "collaborator",
          invitedByUserId: input.invitedByUserId,
          revokedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(projectCompanyGrants.id, existing.id))
        .returning();
      return updated!;
    }

    const [created] = await db
      .insert(projectCompanyGrants)
      .values({
        projectId: input.projectId,
        grantedToCompanyId: input.grantedToCompanyId,
        userId: input.userId,
        role: "collaborator",
        status,
        invitedByUserId: input.invitedByUserId,
      })
      .returning();
    return created!;
  }

  async function accept(input: {
    grantId: string;
    actorUserId: string;
  }): Promise<ProjectCompanyGrantRow> {
    const grant = await getGrantOrThrow(input.grantId);
    if (grant.userId !== input.actorUserId) {
      throw forbidden("Only the invited user can accept this grant");
    }
    if (grant.status === "active") return grant;
    if (grant.status === "revoked") {
      throw conflict("Grant was revoked; ask the owner to invite again");
    }
    if (grant.status !== "pending") {
      throw conflict(`Grant cannot be accepted from status ${grant.status}`);
    }

    const [updated] = await db
      .update(projectCompanyGrants)
      .set({ status: "active", revokedAt: null, updatedAt: new Date() })
      .where(eq(projectCompanyGrants.id, grant.id))
      .returning();
    return updated!;
  }

  /** Owner company member revokes a collaborator grant. */
  async function revoke(input: {
    grantId: string;
    actorCompanyIds: string[];
  }): Promise<ProjectCompanyGrantRow> {
    const grant = await getGrantOrThrow(input.grantId);
    const project = await getProjectOrThrow(grant.projectId);
    if (!input.actorCompanyIds.includes(project.companyId)) {
      throw forbidden("Only the project owner company can revoke this grant");
    }
    if (grant.status === "revoked") return grant;

    const [updated] = await db
      .update(projectCompanyGrants)
      .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(projectCompanyGrants.id, grant.id))
      .returning();
    return updated!;
  }

  /** Collaborator leaves — revoke own grant. */
  async function leave(input: {
    grantId: string;
    actorUserId: string;
  }): Promise<ProjectCompanyGrantRow> {
    const grant = await getGrantOrThrow(input.grantId);
    if (grant.userId !== input.actorUserId) {
      throw forbidden("Only the grant holder can leave");
    }
    if (grant.status === "revoked") return grant;

    const [updated] = await db
      .update(projectCompanyGrants)
      .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(projectCompanyGrants.id, grant.id))
      .returning();
    return updated!;
  }

  async function listConnections(companyId: string, selfUserId: string | null): Promise<ProjectConnection[]> {
    const ownedProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.companyId, companyId));
    const ownedIds = ownedProjects.map((p) => p.id);

    const grantRows =
      ownedIds.length === 0
        ? await db
            .select()
            .from(projectCompanyGrants)
            .where(
              and(
                eq(projectCompanyGrants.grantedToCompanyId, companyId),
                inArray(projectCompanyGrants.status, ["active", "pending"]),
              ),
            )
        : await db
            .select()
            .from(projectCompanyGrants)
            .where(
              and(
                inArray(projectCompanyGrants.status, ["active", "pending"]),
                or(
                  inArray(projectCompanyGrants.projectId, ownedIds),
                  eq(projectCompanyGrants.grantedToCompanyId, companyId),
                ),
              ),
            );

    // Counterparties: when we own the project, the grant's user; when we are
    // the collaborator, resolve the owner company's users via invitedBy or
    // skip self and surface the owner side via project.companyId + inviter.
    const byKey = new Map<string, ProjectConnection>();

    const projectOwnerById = new Map<string, string>();
    if (grantRows.length > 0) {
      const projectIds = [...new Set(grantRows.map((g) => g.projectId))];
      const projectRows = await db
        .select({ id: projects.id, companyId: projects.companyId })
        .from(projects)
        .where(inArray(projects.id, projectIds));
      for (const p of projectRows) projectOwnerById.set(p.id, p.companyId);
    }

    const userIds = new Set<string>();
    for (const g of grantRows) {
      if (g.userId !== selfUserId) userIds.add(g.userId);
      if (g.invitedByUserId && g.invitedByUserId !== selfUserId) userIds.add(g.invitedByUserId);
    }

    const names = new Map<string, string>();
    if (userIds.size > 0) {
      const users = await db
        .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
        .from(authUsers)
        .where(inArray(authUsers.id, [...userIds]));
      for (const u of users) {
        names.set(u.id, u.name?.trim() || u.email || u.id);
      }
    }

    for (const g of grantRows) {
      const ownerCompanyId = projectOwnerById.get(g.projectId);
      if (!ownerCompanyId) continue;

      // Owner's view: collaborator is the connection.
      if (ownerCompanyId === companyId) {
        if (selfUserId && g.userId === selfUserId) continue;
        const key = `${g.userId}:${g.grantedToCompanyId}`;
        const row = byKey.get(key) ?? {
          userId: g.userId,
          companyId: g.grantedToCompanyId,
          displayName: names.get(g.userId) ?? g.userId,
          projectIds: [],
        };
        if (!row.projectIds.includes(g.projectId)) row.projectIds.push(g.projectId);
        row.displayName = names.get(g.userId) ?? row.displayName;
        byKey.set(key, row);
        continue;
      }

      // Collaborator's view: connection is the inviter (or owner company placeholder).
      if (g.grantedToCompanyId === companyId) {
        const otherUserId = g.invitedByUserId;
        if (!otherUserId || (selfUserId && otherUserId === selfUserId)) {
          // No inviter recorded — still expose owner company as a synthetic row
          // keyed by company so Connections isn't empty after accept.
          const key = `owner:${ownerCompanyId}`;
          const row = byKey.get(key) ?? {
            userId: otherUserId ?? `company:${ownerCompanyId}`,
            companyId: ownerCompanyId,
            displayName: names.get(otherUserId ?? "") ?? "Shared project owner",
            projectIds: [],
          };
          if (!row.projectIds.includes(g.projectId)) row.projectIds.push(g.projectId);
          byKey.set(key, row);
          continue;
        }
        const key = `${otherUserId}:${ownerCompanyId}`;
        const row = byKey.get(key) ?? {
          userId: otherUserId,
          companyId: ownerCompanyId,
          displayName: names.get(otherUserId) ?? otherUserId,
          projectIds: [],
        };
        if (!row.projectIds.includes(g.projectId)) row.projectIds.push(g.projectId);
        row.displayName = names.get(otherUserId) ?? row.displayName;
        byKey.set(key, row);
      }
    }

    return Array.from(byKey.values()).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /**
   * First-invite discovery: exact email → Proxy user + their personal company.
   * Not a browse-all directory — lookup only.
   *
   * Multi-company: prefer the oldest active *owned* company whose company row
   * is active — same heuristic as `companies.bootstrap` / Proxy identity heal
   * (avoids inviting the empty sibling minted after a remapped subject).
   * If the user has no owner memberships, fall back to oldest active membership.
   */
  async function lookupByEmail(email: string): Promise<{
    userId: string;
    companyId: string;
    displayName: string;
    email: string;
  } | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized || !normalized.includes("@")) {
      throw badRequest("A valid email is required");
    }
    const user = await db
      .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
      .from(authUsers)
      .where(sql`lower(${authUsers.email}) = ${normalized}`)
      .then((rows) => rows[0] ?? null);
    if (!user) return null;

    const memberships = await db
      .select({
        companyId: companyMemberships.companyId,
        membershipRole: companyMemberships.membershipRole,
        createdAt: companyMemberships.createdAt,
      })
      .from(companyMemberships)
      .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
      .where(
        and(
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, user.id),
          eq(companyMemberships.status, "active"),
          eq(companies.status, "active"),
        ),
      )
      .orderBy(asc(companyMemberships.createdAt));

    const owned = memberships.filter((row) => row.membershipRole === "owner");
    const membership = owned[0] ?? memberships[0] ?? null;
    if (!membership) return null;

    return {
      userId: user.id,
      companyId: membership.companyId,
      displayName: user.name?.trim() || user.email,
      email: user.email,
    };
  }

  return {
    listForProject,
    invite,
    accept,
    revoke,
    leave,
    listConnections,
    lookupByEmail,
    getProjectOrThrow,
    getGrantOrThrow,
  };
}
