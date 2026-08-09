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

  async function loadSecret(id: string) {
    const [row] = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.id, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * A custody plane that behaves exactly like the real one except every
   * `remove` throws — used to exercise the fail-safe compensating-destroy path
   * (the orphan must survive without the attach throwing).
   */
  function secretsWithThrowingRemove(): ReturnType<typeof secretService> {
    return {
      ...secrets,
      remove: async (_secretId: string) => {
        throw new Error("simulated secrets.remove failure");
      },
    };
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

  it("orphan-unusable invariant: a rolled-back attach whose remove failed leaves an unreferenced secret", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    // A concurrent winner activated the connection after the eligibility read
    // window: it now passes the load check but fails the atomic pending-claim,
    // forcing a mid-tx rollback AFTER the artifact was stored.
    await db
      .update(providerConnections)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(providerConnections.id, connection.id));

    // The compensating destroy keeps failing, so the just-stored orphan cannot
    // be cleaned up inline.
    const svcBrokenRemove = providerConnectionsService(db, {
      secrets: secretsWithThrowingRemove(),
    });

    const result = await svcBrokenRemove.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });

    // Not attached, and the failing remove never masked that outcome.
    expect(result).toEqual({ attached: false, reason: "connection_not_eligible" });

    // The orphan survived (remove failed)…
    const stored = await connectionSecrets(company.id, connection.id);
    expect(stored).toHaveLength(1);
    const orphan = stored[0];

    // …but no live connection references it: it is provably unusable at runtime.
    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("active");
    expect(conn.secretId).toBeNull();
    expect(conn.secretId).not.toBe(orphan.id);
    expect(conn.credentialRef).toBeNull();
  });

  it("failed remove() is fail-safe: attach still returns not-attached, and the leftover is purgeable", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    // Same forced mid-tx rollback as above (active connection loses the claim).
    await db
      .update(providerConnections)
      .set({ status: "active", updatedAt: new Date() })
      .where(eq(providerConnections.id, connection.id));

    const svcBrokenRemove = providerConnectionsService(db, {
      secrets: secretsWithThrowingRemove(),
    });

    // The attach must not throw over the not-attached result despite remove
    // throwing on every retry.
    const result = await svcBrokenRemove.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });
    expect(result).toEqual({ attached: false, reason: "connection_not_eligible" });

    // The connection is untouched by the failed attach (never bound to the orphan).
    const conn = await loadConnection(connection.id);
    expect(conn.secretId).toBeNull();
    expect(conn.credentialRef).toBeNull();

    // The orphan is left behind…
    const before = await connectionSecrets(company.id, connection.id);
    expect(before).toHaveLength(1);

    // …and the GC sweep (with a working remove) reclaims it.
    const purge = await svc.purgeOrphanedProviderConnectionSecrets(company.id);
    expect(purge.purged).toBe(1);
    const after = await connectionSecrets(company.id, connection.id);
    expect(after).toHaveLength(0);
  });

  it("a pre-existing orphan under the connection's key does not block a later legitimate attach", async () => {
    const company = await seedCompany();
    const { connection, sessionId } = await seedPendingConnectionWithSession(company);

    // Seed a leftover orphan under the connection's fixed custody key (as if a
    // prior attach's compensating remove had failed).
    const orphan = await secrets.create(
      company.id,
      {
        name: `provider-connection-${connection.provider}`,
        key: `provider-connection-${connection.id}`,
        provider: "local_encrypted",
        value: "STALE-ORPHAN-BYTES",
        managedMode: "paperclip_managed",
      },
      { userId: "local-board", agentId: null },
    );

    // A fresh, legitimate attach for the same connection must still succeed — a
    // colliding create would have thrown; instead the orphan is reused (rotated).
    const result = await svc.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });

    expect(result.attached).toBe(true);
    expect(result.secretId).toBe(orphan.id);

    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("active");
    expect(conn.secretId).toBe(orphan.id);

    // Exactly one live secret under the key (the reused orphan), now carrying
    // the fresh artifact — not the stale bytes.
    const stored = await connectionSecrets(company.id, connection.id);
    expect(stored).toHaveLength(1);
    const resolved = await secrets.resolveSecretValue(company.id, orphan.id, "latest");
    expect(resolved).toBe(ARTIFACT);
  });

  it("purgeOrphanedProviderConnectionSecrets removes unreferenced secrets and keeps active-connection ones", async () => {
    const company = await seedCompany();
    const { connection } = await seedPendingConnectionWithSession(company);

    // A fully attached connection: its secret is referenced and must survive.
    const attach = await svc.attachCredential({
      companyId: company.id,
      connectionId: connection.id,
      sessionId: (await svc.getActiveSession({ companyId: company.id, ownerUserId: "local-board" }))!.sessionId,
      artifact: ARTIFACT,
      actor: { userId: "local-board" },
    });
    expect(attach.attached).toBe(true);
    const referencedSecretId = attach.secretId!;

    // An unreferenced provider-connection secret (no live connection points at it).
    const orphan = await secrets.create(
      company.id,
      {
        name: `provider-connection-orphan-${randomUUID().slice(0, 8)}`,
        key: `provider-connection-${randomUUID()}`,
        provider: "local_encrypted",
        value: "ORPHAN-BYTES",
        managedMode: "paperclip_managed",
      },
      { userId: "local-board", agentId: null },
    );

    const first = await svc.purgeOrphanedProviderConnectionSecrets(company.id);
    expect(first.purged).toBe(1);

    // Referenced secret and its active connection are intact.
    expect(await loadSecret(referencedSecretId)).not.toBeNull();
    const conn = await loadConnection(connection.id);
    expect(conn.status).toBe("active");
    expect(conn.secretId).toBe(referencedSecretId);

    // The orphan is gone.
    expect(await loadSecret(orphan.id)).toBeNull();

    // Idempotent: a second sweep finds nothing to purge.
    const second = await svc.purgeOrphanedProviderConnectionSecrets(company.id);
    expect(second.purged).toBe(0);
  });
});
