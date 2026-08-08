import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  companies,
  companySecrets,
  companySecretVersions,
  createDb,
  providerAuthenticationSessions,
  providerConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { providerConnectionsService, toCredentialRefKind } from "../services/provider-connections.js";
import { secretService } from "../services/secrets.js";

const ARTIFACT = "TEST-ARTIFACT-XYZ";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping provider-connections custody tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("toCredentialRefKind", () => {
  it("maps oauth -> oauth_connection and api_key -> llm_api_key", () => {
    expect(toCredentialRefKind("oauth")).toBe("oauth_connection");
    expect(toCredentialRefKind("api_key")).toBe("llm_api_key");
  });

  it("rejects an unknown authentication method", () => {
    expect(() => toCredentialRefKind("smtp")).toThrowError();
  });
});

describeEmbeddedPostgres("providerConnectionsService.attachCredential (custody)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof providerConnectionsService>;
  let secrets!: ReturnType<typeof secretService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-connections-custody-");
    db = createDb(tempDb.connectionString);
    svc = providerConnectionsService(db);
    secrets = secretService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(providerAuthenticationSessions);
    await db.delete(providerConnections);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Custody Co", issuePrefix: `C${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}` })
      .returning();
    return company;
  }

  async function seedPendingConnectionWithSession(company: { id: string }) {
    const connection = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    const { session } = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: connection.id,
    });
    return { connection, sessionId: session.sessionId };
  }

  async function loadConnection(id: string) {
    const [row] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, id))
      .limit(1);
    return row;
  }

  async function loadSession(id: string) {
    const [row] = await db
      .select()
      .from(providerAuthenticationSessions)
      .where(eq(providerAuthenticationSessions.id, id))
      .limit(1);
    return row;
  }

  async function connectionSecrets(companyId: string, connectionId: string) {
    return db
      .select()
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.companyId, companyId),
          eq(companySecrets.key, `provider-connection-${connectionId}`),
        ),
      );
  }

  it("stores the artifact in custody, activates the connection, and never leaks the raw artifact", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    const result = await svc.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
      providerAccountId: "acct_123",
      providerMetadata: { plan: "pro" },
    });

    expect(result.attached).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.secretId).toBeTruthy();

    // Connection row: active, pointer-only credential, no raw artifact anywhere.
    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("active");
    expect(conn.secretId).toBe(result.secretId);
    expect(conn.credentialRef).toMatchObject({ kind: "oauth_connection", secretId: result.secretId });
    expect(conn.providerAccountId).toBe("acct_123");
    expect(conn.lastValidatedAt).not.toBeNull();
    expect(JSON.stringify(conn)).not.toContain(ARTIFACT);

    // Session row: succeeded, providerRowId points at the connection, no artifact.
    const session = await loadSession(sessionId);
    expect(session.status).toBe("succeeded");
    expect(session.providerRowId).toBe(connection.id);
    expect(JSON.stringify(session)).not.toContain(ARTIFACT);

    // The returned DTO also never carries the raw artifact.
    expect(JSON.stringify(result)).not.toContain(ARTIFACT);

    // Custody proof: only secretService (encrypted) can hand the artifact back.
    const resolved = await secrets.resolveSecretValue(company.id, result.secretId!, "latest");
    expect(resolved).toBe(ARTIFACT);
  });

  it("does not resurrect or activate anything (and stores no secret) when the session already cancelled", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    // A cancel lands first (the race winner).
    await svc.cancelSession({ companyId: company.id, connectionId: connection.id, sessionId });

    const result = await svc.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });

    expect(result).toEqual({ attached: false, reason: "session_not_eligible" });

    // Connection stays pending, unactivated, with no credential pointer.
    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("pending");
    expect(conn.secretId).toBeNull();
    expect(conn.credentialRef).toBeNull();

    // No secret was stored for this connection (early return before custody).
    const stored = await connectionSecrets(company.id, connection.id);
    expect(stored).toHaveLength(0);
  });

  it("does not resurrect a revoked connection and stores no secret", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    // The connection was revoked out from under the ceremony.
    await db
      .update(providerConnections)
      .set({ status: "revoked", revokedAt: new Date() })
      .where(eq(providerConnections.id, connection.id));

    const result = await svc.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });

    expect(result).toEqual({ attached: false, reason: "connection_not_eligible" });

    // Still revoked — not resurrected to active, no credential pointer.
    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("revoked");
    expect(conn.secretId).toBeNull();
    expect(conn.credentialRef).toBeNull();

    const stored = await connectionSecrets(company.id, connection.id);
    expect(stored).toHaveLength(0);
  });
});
