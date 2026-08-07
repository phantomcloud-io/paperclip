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
import { companies, companyMemberships, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { deriveCompanyHumanAudience } from "../services/user-model-audience.ts";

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
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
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
});
