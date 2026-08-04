import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships } from "@paperclipai/db";
import { notFound } from "../errors.js";

/**
 * Active company membership required for human issue assignees.
 * Same predicate as issueService assignee updates.
 */
export async function isAssignableUser(
  db: Db,
  companyId: string,
  userId: string,
): Promise<boolean> {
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
  return Boolean(membership);
}

export async function assertAssignableUser(
  db: Db,
  companyId: string,
  userId: string,
): Promise<void> {
  if (!(await isAssignableUser(db, companyId, userId))) {
    throw notFound("Assignee user not found");
  }
}
