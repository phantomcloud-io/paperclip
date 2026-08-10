/**
 * Explicit existing-work commands (founder acceptance failure 2026-08-10):
 * "rerun VAN-241" must resolve the durable ID against the store and resume
 * the EXISTING commitment — never a card, never a duplicate, never generic
 * lookup machinery. The canonical fixture is the live STT transcript:
 * "Can you rerun the TAS van 241?" (lowercase, space for hyphen, garbled
 * "task").
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExplicitWorkCommand } from "../services/commitment-resume.js";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping explicit-work-command db tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("resolveExplicitWorkCommand (real rows)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let issueId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-explicit-cmd-");
    db = createDb(tempDb.connectionString);
    const company = await db
      .insert(companies)
      .values({ name: "Explicit Co", issuePrefix: "VAN" })
      .returning()
      .then((rows) => rows[0]!);
    companyId = company.id;
    const issue = await db
      .insert(issues)
      .values({
        companyId,
        identifier: "VAN-241",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "blocked",
      })
      .returning()
      .then((rows) => rows[0]!);
    issueId = issue.id;
  }, 30_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const resolve = (body: string) => resolveExplicitWorkCommand(db, { companyId, body });

  it("the live STT utterance resolves the durable ID: lowercase, space-separated, garbled filler", async () => {
    const result = await resolve("Can you rerun the TAS van 241?");
    expect(result).toEqual({
      kind: "target",
      target: {
        issueId,
        identifier: "VAN-241",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        greetingMessageId: null,
      },
    });
  });

  it.each([
    "rerun VAN-241",
    "Re-run van-241 please",
    "resume VAN 241",
    "retry the van 241 task",
    "restart VAN-241",
    "continue VAN-241",
  ])("resolves %j", async (body) => {
    const result = await resolve(body);
    expect(result).toMatchObject({ kind: "target", target: { issueId } });
  });

  it.each([
    // Negation before the verb is never a command.
    "don't rerun VAN-241",
    "do not restart van 241",
    "hold off on rerunning VAN-241",
    // Questions and mentions without a resume verb are not commands.
    "what's the status of VAN-241?",
    "tell me about VAN-241",
    // No durable ID at all: contextual machinery (P2a) owns these.
    "rerun that task",
    "please continue",
  ])("does not claim %j", async (body) => {
    expect(await resolve(body)).toBeNull();
  });

  it("an unknown ID with the company prefix is a definitive not-found, never a card", async () => {
    expect(await resolve("rerun VAN-999")).toEqual({ kind: "not_found", identifier: "VAN-999" });
  });

  it("foreign-looking tokens fall through to the model instead of hijacking the turn", async () => {
    expect(await resolve("rerun route 66")).toBeNull();
    expect(await resolve("run highway 101 again")).toBeNull();
  });

  it("utterance order wins when several IDs are named", async () => {
    const other = await db
      .insert(issues)
      .values({ companyId, identifier: "VAN-300", title: "Ship exports", status: "todo" })
      .returning()
      .then((rows) => rows[0]!);
    const result = await resolve("rerun VAN-300 and then VAN-241");
    expect(result).toMatchObject({ kind: "target", target: { issueId: other.id } });
  });
});
