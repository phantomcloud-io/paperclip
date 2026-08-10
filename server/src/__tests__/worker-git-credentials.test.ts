/**
 * Worker repository push credential handoff (worker-environment lane, founder GO
 * 2026-08-10). The contract, pinned:
 *  - fresh installation token narrowed to the delivered repos and
 *    {contents: write, metadata: read};
 *  - env-only delivery (extraheader via GIT_CONFIG_*), numbering continues
 *    past existing entries, credential-bearing keys named for redaction;
 *  - NO PAT fallback; policy-read integrations yield nothing; every missing
 *    precondition fails closed to today's read-only behavior.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companies, companyIntegrations, companySecrets, createDb } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildWorkerGitPushEnv } from "../services/worker-git-credentials.js";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping worker-git-credentials tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const APP_MATERIAL = JSON.stringify({
  type: "github_app",
  appId: "12345",
  privateKey: "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----",
});

describeEmbeddedPostgres("buildWorkerGitPushEnv (real rows)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-worker-git-");
    db = createDb(tempDb.connectionString);
    const company = await db
      .insert(companies)
      .values({ name: "Git Co", issuePrefix: "GC" })
      .returning()
      .then((rows) => rows[0]!);
    companyId = company.id;
  }, 30_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(companyIntegrations).where(eq(companyIntegrations.companyId, companyId));
    await db.delete(companySecrets).where(eq(companySecrets.companyId, companyId));
  });

  async function seedIntegration(config: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    const secretId = randomUUID();
    await db.insert(companySecrets).values({
      id: secretId,
      companyId,
      key: `integration-${secretId.slice(0, 8)}`,
      name: `Integration secret ${secretId.slice(0, 8)}`,
      provider: "local_encrypted",
      status: "active",
      managedMode: "paperclip_managed",
      latestVersion: 1,
    } as never);
    return db
      .insert(companyIntegrations)
      .values({
        companyId,
        provider: "github",
        status: "connected",
        secretId,
        externalRef: "150224049",
        config,
        ...overrides,
      } as never)
      .returning()
      .then((rows) => rows[0]!);
  }

  const deps = () => {
    const mint = vi.fn(async () => ({
      token: "ghs_test_installation_token",
      expiresAt: new Date(Date.now() + 3600_000),
      permissions: { contents: "write", metadata: "read" },
    }));
    return {
      mint: mint as never,
      mintMock: mint,
      resolveSecretMaterial: vi.fn(async () => APP_MATERIAL),
    };
  };

  it("mints a token narrowed to the delivered repos and delivers env-only git config", async () => {
    await seedIntegration({ flow: "manifest", contentsPermission: "write", orgLogin: "PhantomOrganization" });
    const d = deps();
    const result = await buildWorkerGitPushEnv(
      db,
      {
        companyId,
        repoUrls: [
          "https://github.com/PhantomOrganization/paperclip",
          "https://github.com/PhantomOrganization/proxy.git",
          "https://github.com/SomeoneElse/other",
          "https://gitlab.com/PhantomOrganization/nope",
          null,
        ],
        baseEnv: {},
      },
      { mint: d.mint, resolveSecretMaterial: d.resolveSecretMaterial },
    );
    expect(result).not.toBeNull();
    // Narrowing: exactly the delivered repos owned by the installation
    // account, write+metadata only.
    const mintCall = d.mintMock.mock.calls[0]! as unknown[];
    expect(mintCall[1]).toBe("150224049");
    expect(mintCall[2]).toMatchObject({
      permissions: { contents: "write", metadata: "read" },
      repositories: ["paperclip", "proxy"],
    });
    expect(result!.repositories).toEqual([
      "PhantomOrganization/paperclip",
      "PhantomOrganization/proxy",
    ]);
    // Env-only delivery, same extraheader mechanism as the clone path.
    expect(result!.env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(result!.env.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
    expect(result!.env.GIT_CONFIG_COUNT).toBe("1");
    expect(result!.env.GIT_TERMINAL_PROMPT).toBe("0");
    // The credential-bearing key is named for redaction.
    expect(result!.secretEnvKeys).toEqual(["GIT_CONFIG_VALUE_0"]);
    // Raw credential VALUES are enumerated for run-log scrubbing (review
    // #274): the raw token and its basic-auth form.
    expect(result!.scrubValues).toContain("ghs_test_installation_token");
    expect(result!.scrubValues.some((v) => result!.env.GIT_CONFIG_VALUE_0.includes(v) && v !== "ghs_test_installation_token")).toBe(true);
    // The raw token never appears outside the basic-auth header value.
    expect(JSON.stringify(result!.env.GIT_CONFIG_KEY_0)).not.toContain("ghs_");
  });

  it("continues GIT_CONFIG numbering past entries the adapter env already carries", async () => {
    await seedIntegration({ flow: "manifest", contentsPermission: "write", orgLogin: "PhantomOrganization" });
    const d = deps();
    const result = await buildWorkerGitPushEnv(
      db,
      {
        companyId,
        repoUrls: ["https://github.com/PhantomOrganization/paperclip"],
        baseEnv: { GIT_CONFIG_COUNT: "2" },
      },
      { mint: d.mint, resolveSecretMaterial: d.resolveSecretMaterial },
    );
    expect(result!.env.GIT_CONFIG_KEY_2).toBe("http.https://github.com/.extraheader");
    expect(result!.env.GIT_CONFIG_COUNT).toBe("3");
    expect(result!.secretEnvKeys).toEqual(["GIT_CONFIG_VALUE_2"]);
  });

  it("NO PAT fallback: a pat-flow integration yields nothing (founder rule)", async () => {
    await seedIntegration({ flow: "pat", contentsPermission: "write" });
    const d = deps();
    expect(
      await buildWorkerGitPushEnv(
        db,
        { companyId, repoUrls: ["https://github.com/PhantomOrganization/paperclip"], baseEnv: {} },
        { mint: d.mint, resolveSecretMaterial: d.resolveSecretMaterial },
      ),
    ).toBeNull();
    expect(d.mintMock).not.toHaveBeenCalled();
  });

  it("policy gate: contentsPermission read fails closed without minting", async () => {
    await seedIntegration({ flow: "manifest", contentsPermission: "read", orgLogin: "PhantomOrganization" });
    const d = deps();
    expect(
      await buildWorkerGitPushEnv(
        db,
        { companyId, repoUrls: ["https://github.com/PhantomOrganization/paperclip"], baseEnv: {} },
        { mint: d.mint, resolveSecretMaterial: d.resolveSecretMaterial },
      ),
    ).toBeNull();
    expect(d.mintMock).not.toHaveBeenCalled();
  });

  it("no github repos, foreign-owner repos only, missing material, and failed mint all fail closed", async () => {
    await seedIntegration({ flow: "manifest", contentsPermission: "write", orgLogin: "PhantomOrganization" });
    const d = deps();
    expect(
      await buildWorkerGitPushEnv(db, { companyId, repoUrls: [null, "not-a-url"], baseEnv: {} }, d),
    ).toBeNull();
    expect(
      await buildWorkerGitPushEnv(
        db,
        { companyId, repoUrls: ["https://github.com/OtherOrg/repo"], baseEnv: {} },
        { mint: d.mint, resolveSecretMaterial: d.resolveSecretMaterial },
      ),
    ).toBeNull();
    expect(
      await buildWorkerGitPushEnv(
        db,
        { companyId, repoUrls: ["https://github.com/PhantomOrganization/paperclip"], baseEnv: {} },
        {
          mint: d.mint,
          resolveSecretMaterial: vi.fn(async () => {
            throw new Error("custody unavailable");
          }),
        },
      ),
    ).toBeNull();
    expect(
      await buildWorkerGitPushEnv(
        db,
        { companyId, repoUrls: ["https://github.com/PhantomOrganization/paperclip"], baseEnv: {} },
        {
          mint: vi.fn(async () => null) as never,
          resolveSecretMaterial: d.resolveSecretMaterial,
        },
      ),
    ).toBeNull();
  });
});

describe("structural pins: the handoff is wired and cannot be deleted quietly", () => {
  it("heartbeat injects after the fingerprint, allowlisted local adapters only, never under low_trust_review, with redaction registration", async () => {
    const { readFileSync } = await import("node:fs");
    const heartbeat = readFileSync(
      new URL("../services/heartbeat.ts", import.meta.url),
      "utf8",
    );
    // Review #274 BLOCK: the adapter-family allowlist sits between the
    // execution-target check and the trust gate — cursor_cloud (uploads env
    // to a third party) and acpx_local (persists env to a wrapper file)
    // both pass the target check and MUST be excluded here. Review note b:
    // an ACTIVE external override changes the implementation behind an
    // allowlisted name and must also be excluded.
    expect(heartbeat).toMatch(
      /executionTargetKindForGitPush === "local" &&[\s\S]{0,600}?GIT_PUSH_ENV_ADAPTER_ALLOWLIST\.has\(agent\.adapterType\) &&[\s\S]{0,400}?!isBuiltinAdapterOverridden\(agent\.adapterType\) &&\s*trustPreset\?\.kind !== "low_trust_review"/,
    );
    // Run-log value scrub is registered and applied inside onLog.
    expect(heartbeat).toMatch(/runLogSecretValues\.push\(\.\.\.gitPushEnv\.scrubValues\);/);
    expect(heartbeat).toMatch(/scrubRunLogSecretValues\(redactCurrentUserText\(chunk/);
    // Defensive copy: injection can never mutate the fingerprint-fed object.
    expect(heartbeat).toMatch(
      /const adapterRuntimeConfig = \{\s*\.\.\.\(await mergeAdapterDefaultsFromPlugin\(db, adapter, runtimeConfig\)\),\s*\};/,
    );
    expect(heartbeat).toMatch(
      /for \(const key of gitPushEnv\.secretEnvKeys\) secretKeys\.add\(key\);/,
    );
    // Injection sits AFTER mergeAdapterDefaultsFromPlugin (post-fingerprint).
    const mergeIndex = heartbeat.indexOf("await mergeAdapterDefaultsFromPlugin(db, adapter, runtimeConfig)");
    const injectIndex = heartbeat.indexOf("buildWorkerGitPushEnv(db,");
    expect(mergeIndex).toBeGreaterThan(0);
    expect(injectIndex).toBeGreaterThan(mergeIndex);
  });

  it("the adapter allowlist contains ONLY the proven in-process families", async () => {
    const { GIT_PUSH_ENV_ADAPTER_ALLOWLIST } = await import("../services/worker-git-credentials.js");
    expect([...GIT_PUSH_ENV_ADAPTER_ALLOWLIST].sort()).toEqual(["claude_local", "codex_local"]);
    // The review's run-proven leak families must never appear here.
    expect(GIT_PUSH_ENV_ADAPTER_ALLOWLIST.has("cursor_cloud")).toBe(false);
    expect(GIT_PUSH_ENV_ADAPTER_ALLOWLIST.has("acpx_local")).toBe(false);
  });

  it("an active external override strips an allowlisted name of its trust (review note b)", async () => {
    const registry = await import("../adapters/registry.js");
    expect(registry.isBuiltinAdapterOverridden("claude_local")).toBe(false);
    const fake = {
      type: "claude_local",
      displayName: "override",
      execute: async () => ({ status: "succeeded" as const }),
    };
    registry.registerServerAdapter(fake as never);
    try {
      expect(registry.isBuiltinAdapterOverridden("claude_local")).toBe(true);
      registry.setOverridePaused("claude_local", true);
      expect(registry.isBuiltinAdapterOverridden("claude_local")).toBe(false);
      registry.setOverridePaused("claude_local", false);
      expect(registry.isBuiltinAdapterOverridden("claude_local")).toBe(true);
    } finally {
      registry.unregisterServerAdapter("claude_local");
    }
    expect(registry.isBuiltinAdapterOverridden("claude_local")).toBe(false);
  });

  it("the mint request carries repositories narrowing in the POST body", async () => {
    const { readFileSync } = await import("node:fs");
    const auth = readFileSync(
      new URL("../services/github-app-auth.ts", import.meta.url),
      "utf8",
    );
    expect(auth).toMatch(/bodyFields\.repositories = options\.repositories;/);
  });
});
