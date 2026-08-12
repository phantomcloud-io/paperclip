/**
 * The privacy gate itself, against a real database.
 *
 * deriveCompanyHumanAudience is the ONE predicate standing between a person's
 * approved model and every other human in the company. The dispatch and
 * facilitator suites both drive it through fakes whose `where` callback
 * discards the predicate and replays queued rows, so those suites prove the
 * classification of a row COUNT and nothing about which rows Postgres would
 * actually return. That gap is fail-open in one specific direction: a predicate
 * that also matched on the subject would return exactly one row in every
 * company, classify every company "sole_human_subject", and leak person context
 * into multi-human dispatch snapshots.
 *
 * These tests therefore run the real query against real rows: every case below
 * is decided by what the WHERE clause selects, not by a queued fixture.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  companyMemberships,
  createDb,
  projectCompanyGrants,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  deriveCompanyHumanAudience,
  deriveProjectReach,
} from "../services/user-model-audience.ts";
import { authorizationService } from "../services/authorization.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres user-model audience tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("deriveCompanyHumanAudience (real database)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-user-model-audience-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectCompanyGrants);
    await db.delete(projects);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    return companyId;
  }

  async function addMember(
    companyId: string,
    principalId: string,
    overrides: { principalType?: string; status?: string } = {},
  ) {
    await db.insert(companyMemberships).values({
      companyId,
      principalType: overrides.principalType ?? "user",
      principalId,
      membershipRole: "member",
      status: overrides.status ?? "active",
    });
  }

  it("classifies the lone active human who is the subject as sole_human_subject", async () => {
    const companyId = await seedCompany();
    const subjectUserId = `subject-${randomUUID()}`;
    await addMember(companyId, subjectUserId);

    await expect(deriveCompanyHumanAudience(db, { companyId, subjectUserId })).resolves.toBe(
      "sole_human_subject",
    );
  }, 20_000);

  it("classifies a company with a second active human as multi_human_company", async () => {
    // The fail-open case: a predicate that also filtered on the subject would
    // return one row here and wrongly report sole_human_subject.
    const companyId = await seedCompany();
    const subjectUserId = `subject-${randomUUID()}`;
    await addMember(companyId, subjectUserId);
    await addMember(companyId, `coworker-${randomUUID()}`);

    await expect(deriveCompanyHumanAudience(db, { companyId, subjectUserId })).resolves.toBe(
      "multi_human_company",
    );
  }, 20_000);

  it("classifies a lone active human who is not the subject as subject_mismatch", async () => {
    const companyId = await seedCompany();
    await addMember(companyId, `someone-else-${randomUUID()}`);

    await expect(
      deriveCompanyHumanAudience(db, { companyId, subjectUserId: `subject-${randomUUID()}` }),
    ).resolves.toBe("subject_mismatch");
  }, 20_000);

  it("fails closed with membership_unresolved when the company has no active human rows", async () => {
    const companyId = await seedCompany();

    await expect(
      deriveCompanyHumanAudience(db, { companyId, subjectUserId: `subject-${randomUUID()}` }),
    ).resolves.toBe("membership_unresolved");
  }, 20_000);

  it("counts only active user principals: agents and inactive humans do not widen or narrow the audience", async () => {
    const companyId = await seedCompany();
    const subjectUserId = `subject-${randomUUID()}`;
    await addMember(companyId, subjectUserId);
    // A second HUMAN whose membership was archived (services/access.ts writes
    // that status on removal), and a machine principal: neither is an active
    // human reader, so the company is still sole_human_subject.
    await addMember(companyId, `former-${randomUUID()}`, { status: "archived" });
    await addMember(companyId, `agent-${randomUUID()}`, { principalType: "agent" });

    await expect(deriveCompanyHumanAudience(db, { companyId, subjectUserId })).resolves.toBe(
      "sole_human_subject",
    );
  }, 20_000);

  it("scopes to the company: an active human elsewhere never narrows this company's audience", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const subjectUserId = `subject-${randomUUID()}`;
    await addMember(companyId, subjectUserId);
    await addMember(otherCompanyId, `outsider-${randomUUID()}`);

    await expect(deriveCompanyHumanAudience(db, { companyId, subjectUserId })).resolves.toBe(
      "sole_human_subject",
    );
    // And the subject is a stranger in the other company, not its sole human.
    await expect(
      deriveCompanyHumanAudience(db, { companyId: otherCompanyId, subjectUserId }),
    ).resolves.toBe("subject_mismatch");
  }, 20_000);

  /**
   * The second reach bound. deriveCompanyHumanAudience counts
   * company_memberships and is structurally blind to project_company_grants,
   * which lets a user in a DIFFERENT company read a shared project's issues
   * with no membership in the owning company at all. These cases run the real
   * predicate against real rows, because the status vocabulary is the whole
   * rule: "active" narrows, "pending" and "revoked" must not.
   */
  describe("deriveProjectReach", () => {
    async function seedProject(companyId: string) {
      const projectId = randomUUID();
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Shared Project",
        status: "active",
      });
      return projectId;
    }

    async function addGrant(
      projectId: string,
      grantedToCompanyId: string,
      status: string,
    ) {
      await db.insert(projectCompanyGrants).values({
        projectId,
        grantedToCompanyId,
        userId: `collaborator-${randomUUID()}`,
        role: "collaborator",
        status,
        ...(status === "revoked" ? { revokedAt: new Date() } : {}),
      });
    }

    it("reports granted when the company's own project carries an active grant", async () => {
      const ownerCompanyId = await seedCompany();
      const granteeCompanyId = await seedCompany();
      const projectId = await seedProject(ownerCompanyId);
      await addGrant(projectId, granteeCompanyId, "active");

      await expect(
        deriveProjectReach(db, { companyId: ownerCompanyId, projectId }),
      ).resolves.toBe("granted");
    }, 20_000);

    it("reports none for the company's own project with no grant rows at all", async () => {
      const ownerCompanyId = await seedCompany();
      const projectId = await seedProject(ownerCompanyId);

      await expect(
        deriveProjectReach(db, { companyId: ownerCompanyId, projectId }),
      ).resolves.toBe("none");
    }, 20_000);

    it("reports none for revoked and pending grants on an owned project", async () => {
      const ownerCompanyId = await seedCompany();
      const revokedGranteeId = await seedCompany();
      const pendingGranteeId = await seedCompany();
      const projectId = await seedProject(ownerCompanyId);
      // services/project-company-grants.ts writes exactly these on revoke and
      // on invite; the read gate in authorization.ts keys on status "active".
      await addGrant(projectId, revokedGranteeId, "revoked");
      await addGrant(projectId, pendingGranteeId, "pending");

      await expect(
        deriveProjectReach(db, { companyId: ownerCompanyId, projectId }),
      ).resolves.toBe("none");
    }, 20_000);

    it("reports foreign when the project belongs to another company, whatever the grants say", async () => {
      // The fail-open this function exists to close. services/issues.ts lets a
      // company hold issues on a foreign project, and the owning company reads
      // every issue on its own project with no grant predicate at all, so a
      // revoked grant (or none) must NOT read as "reach is my company".
      const ownerCompanyId = await seedCompany();
      const executingCompanyId = await seedCompany();
      const projectId = await seedProject(ownerCompanyId);

      await expect(
        deriveProjectReach(db, { companyId: executingCompanyId, projectId }),
      ).resolves.toBe("foreign");

      await addGrant(projectId, executingCompanyId, "revoked");
      await expect(
        deriveProjectReach(db, { companyId: executingCompanyId, projectId }),
      ).resolves.toBe("foreign");

      await addGrant(projectId, await seedCompany(), "active");
      await expect(
        deriveProjectReach(db, { companyId: executingCompanyId, projectId }),
      ).resolves.toBe("foreign");
    }, 20_000);

    it("reports unknown_project, not a lookup failure, when the project row does not exist", async () => {
      // Both fail closed, but they are different facts: this query SUCCEEDED
      // and reported the project is gone. An operator who sees the lookup
      // failure rule goes and inspects a healthy database instead of finding
      // the orphaned issue.
      const companyId = await seedCompany();

      await expect(
        deriveProjectReach(db, { companyId, projectId: randomUUID() }),
      ).resolves.toBe("unknown_project");
    }, 20_000);

    it("scopes to the project: a grant on a sibling project does not narrow this one", async () => {
      const ownerCompanyId = await seedCompany();
      const granteeCompanyId = await seedCompany();
      const sharedProjectId = await seedProject(ownerCompanyId);
      const privateProjectId = await seedProject(ownerCompanyId);
      await addGrant(sharedProjectId, granteeCompanyId, "active");

      await expect(
        deriveProjectReach(db, { companyId: ownerCompanyId, projectId: sharedProjectId }),
      ).resolves.toBe("granted");
      await expect(
        deriveProjectReach(db, { companyId: ownerCompanyId, projectId: privateProjectId }),
      ).resolves.toBe("none");
    }, 20_000);

    it("reports none without a project: no project means no sharing surface", async () => {
      const companyId = await seedCompany();
      await expect(deriveProjectReach(db, { companyId, projectId: null })).resolves.toBe("none");
    }, 20_000);

    it("agrees with the authorization read gate on the SAME grant rows", async () => {
      // Couples two status vocabularies that are written independently. If the
      // gate is ever widened to admit "pending" (or narrowed away from
      // "active"), this fails rather than letting the narrowing drift out of
      // step with the reach it is supposed to mirror.
      const ownerCompanyId = await seedCompany();
      const granteeCompanyId = await seedCompany();
      const projectId = await seedProject(ownerCompanyId);
      const outsiderUserId = `outsider-${randomUUID()}`;
      const access = authorizationService(db);

      const gateAllowsOutsider = async () => {
        const decision = await access.decide({
          // An outsider: no membership anywhere in the owning company, so the
          // grant is the only thing that could admit them.
          actor: { type: "board", userId: outsiderUserId, source: "session", memberships: [] },
          action: "project:read",
          resource: { type: "project", companyId: ownerCompanyId, projectId },
        });
        return decision.allowed;
      };
      const reach = () => deriveProjectReach(db, { companyId: ownerCompanyId, projectId });

      for (const status of ["pending", "revoked"]) {
        await db.delete(projectCompanyGrants);
        await db.insert(projectCompanyGrants).values({
          projectId,
          grantedToCompanyId: granteeCompanyId,
          userId: outsiderUserId,
          role: "collaborator",
          status,
          ...(status === "revoked" ? { revokedAt: new Date() } : {}),
        });
        expect(await gateAllowsOutsider()).toBe(false);
        expect(await reach()).toBe("none");
      }

      await db.delete(projectCompanyGrants);
      await db.insert(projectCompanyGrants).values({
        projectId,
        grantedToCompanyId: granteeCompanyId,
        userId: outsiderUserId,
        role: "collaborator",
        status: "active",
      });
      expect(await gateAllowsOutsider()).toBe(true);
      expect(await reach()).toBe("granted");
    }, 20_000);
  });
});
