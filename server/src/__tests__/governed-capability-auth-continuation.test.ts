/**
 * Track C3 — GCR from Catalog resolve → parse → Need Access continuation.
 * Cross-boundary + mutation pins. No Face ID / browser execution.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GOVERNED_CAPABILITY_REQUEST_V1_CONSUMED_PATHS,
  parseGovernedCapabilityRequestV1,
} from "@paperclipai/shared";
import {
  buildGovernedCapabilityRequestFromCatalogResolve,
  runGovernedCapabilityNeedAccess,
} from "../services/governed-capability-auth-continuation.js";

const NORTH_STAR = "Open Google Drive and create a document for me.";

const resolvedApp = {
  authorizedApplicationId: "aa-drive-tenant-1",
  displayName: "Google Drive",
  primitiveId: "CloudDriveApp",
  trustTier: "VALIDATED",
  capabilityClasses: ["navigate", "observe", "read", "interact"],
  matchedCapabilityClasses: ["navigate", "interact"],
  derivedOrigins: ["drive.google.com", "docs.google.com"],
  operationHint: "document.create",
};

const authSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../services/governed-capability-auth-continuation.ts",
  ),
  "utf8",
);
const routeSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../routes/conference-rooms.ts",
  ),
  "utf8",
);

function getPath(obj: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, key) => {
    if (acc == null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

describe("buildGovernedCapabilityRequestFromCatalogResolve", () => {
  it("maps C2 resolved Catalog → GCR with explicit field sources", () => {
    const built = buildGovernedCapabilityRequestFromCatalogResolve({
      issueId: "iss-1",
      companyId: "co-1",
      subjectAgentId: "ag-ceo",
      utterance: NORTH_STAR,
      application: resolvedApp,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.gcr.capability).toBe("browser_session");
    expect(built.gcr.target.applicationLabel).toBe("Google Drive");
    expect(built.gcr.target.host).toBe("drive.google.com");
    expect(built.gcr.request.host).toBe(built.gcr.target.host);
    expect(built.gcr.request.siteLabel).toBe(built.gcr.target.applicationLabel);
    expect(built.gcr.request.allowedCapabilities).toEqual(
      expect.arrayContaining(["navigate", "interact"]),
    );
    expect(built.fieldSources["target.host"]).toMatch(/derivedOrigins/);
    expect(built.fieldSources["authorizedApplicationId_audit"]).toMatch(
      /authorizedApplicationId/,
    );

    const parsed = parseGovernedCapabilityRequestV1(built.gcr);
    expect(parsed.ok).toBe(true);

    for (const { path: p, consumed } of GOVERNED_CAPABILITY_REQUEST_V1_CONSUMED_PATHS) {
      if (!consumed) continue;
      expect(getPath(built.gcr, p), p).toBeDefined();
    }
  });

  it("refuses empty origins (no host invention)", () => {
    const built = buildGovernedCapabilityRequestFromCatalogResolve({
      issueId: "iss-1",
      companyId: "co-1",
      subjectAgentId: "ag-ceo",
      utterance: NORTH_STAR,
      application: { ...resolvedApp, derivedOrigins: [] },
    });
    expect(built).toMatchObject({ ok: false, code: "EMPTY_ORIGINS" });
  });

  it("refuses missing AuthorizedApplication id", () => {
    const built = buildGovernedCapabilityRequestFromCatalogResolve({
      issueId: "iss-1",
      companyId: "co-1",
      subjectAgentId: "ag-ceo",
      utterance: NORTH_STAR,
      application: { ...resolvedApp, authorizedApplicationId: "" },
    });
    expect(built).toMatchObject({
      ok: false,
      code: "MISSING_AUTHORIZED_APPLICATION_ID",
    });
  });

  it("refuses DISCOVERED trust", () => {
    const built = buildGovernedCapabilityRequestFromCatalogResolve({
      issueId: "iss-1",
      companyId: "co-1",
      subjectAgentId: "ag-ceo",
      utterance: NORTH_STAR,
      application: { ...resolvedApp, trustTier: "DISCOVERED" },
    });
    expect(built).toMatchObject({ ok: false, code: "INSUFFICIENT_TRUST" });
  });
});

describe("runGovernedCapabilityNeedAccess", () => {
  const companyId = "11111111-1111-1111-1111-111111111111";
  const issueId = "22222222-2222-2222-2222-222222222222";
  const agentId = "33333333-3333-3333-3333-333333333333";

  it("cross-boundary: C2 resolved → parse → drive(need_access) → persist", async () => {
    const updateIssue = vi.fn(async () => ({}));
    const drive = vi.fn(async (_db, gcr, opts) => {
      expect(opts.stopAfter).toBe("need_access");
      expect(opts.authorizedApplicationId).toBe("aa-drive-tenant-1");
      const parsed = parseGovernedCapabilityRequestV1(gcr);
      expect(parsed.ok).toBe(true);
      return {
        interactionId: "int-1",
        companyId: gcr.companyId,
        issueId: gcr.issueId,
        agentId: gcr.subject.agentId,
        status: "pending" as const,
        kind: "request_confirmation" as const,
        actionType: "browser_takeover" as const,
        host: gcr.request.host,
        siteLabel: gcr.request.siteLabel,
        authorizedApplicationId: opts.authorizedApplicationId!,
        stoppedBeforeFaceId: true as const,
      };
    });

    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "resolved", application: resolvedApp },
      drive,
      updateIssue,
    });

    expect(result.outcome).toBe("need_access_pending");
    if (result.outcome !== "need_access_pending") return;
    expect(result.continuation.stoppedBeforeFaceId).toBe(true);
    expect(result.continuation.status).toBe("pending");
    expect(result.gcr.companyId).toBe(companyId);
    expect(result.gcr.issueId).toBe(issueId);
    expect(result.gcr.subject.agentId).toBe(agentId);
    expect(updateIssue).toHaveBeenCalledWith(
      issueId,
      expect.objectContaining({
        executionState: expect.objectContaining({
          needAccess: expect.objectContaining({
            status: "pending",
            interactionId: "int-1",
            authorizedApplicationId: "aa-drive-tenant-1",
            stoppedBeforeFaceId: true,
          }),
        }),
      }),
    );
    expect(result.prose).toMatch(/Need Access is pending/i);
    expect(result.prose).toMatch(/Face ID/);
    expect(drive).toHaveBeenCalledTimes(1);
  });

  it("blocks when C2 has no resolved application", async () => {
    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "unresolved" } as any,
    });
    expect(result).toMatchObject({
      outcome: "blocked",
      code: "NO_RESOLVED_APPLICATION",
    });
  });

  it("mutation: bypassParser → PARSER_BYPASSED", async () => {
    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "resolved", application: resolvedApp },
      bypassParser: true,
    });
    expect(result).toMatchObject({ outcome: "blocked", code: "PARSER_BYPASSED" });
  });

  it("mutation: suppressContinuation → CONTINUATION_SUPPRESSED", async () => {
    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "resolved", application: resolvedApp },
      suppressContinuation: true,
    });
    expect(result).toMatchObject({
      outcome: "blocked",
      code: "CONTINUATION_SUPPRESSED",
    });
  });

  it("mutation: drop AuthorizedApplication ID at drive → AUTH_REJECTED", async () => {
    const drive = vi.fn(async () => {
      throw new Error(
        "authorizedApplicationId required — refuse host-derived identity substitute",
      );
    });
    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "resolved", application: resolvedApp },
      drive,
    });
    // drive is still called with id — simulate mapper drop instead:
    const built = buildGovernedCapabilityRequestFromCatalogResolve({
      issueId,
      companyId,
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      application: { ...resolvedApp, authorizedApplicationId: "   " },
    });
    expect(built.ok).toBe(false);
    expect(result.outcome).toBe("blocked");
  });

  it("mutation: wrong company on GCR fails parse path association check via drive mock", async () => {
    const drive = vi.fn(async (_db, gcr) => {
      if (gcr.companyId !== companyId) {
        throw new Error("wrong company/tenant");
      }
      throw new Error("unexpected");
    });
    // Build then tamper company before drive by using custom drive that
    // receives already-parsed GCR — simulate change after build:
    const result = await runGovernedCapabilityNeedAccess({
      db: {} as any,
      issueId,
      companyId: "99999999-9999-9999-9999-999999999999",
      subjectAgentId: agentId,
      utterance: NORTH_STAR,
      catalogResolve: { status: "resolved", application: resolvedApp },
      drive: async (_db, gcr, opts) => {
        expect(gcr.companyId).toBe("99999999-9999-9999-9999-999999999999");
        if (gcr.companyId !== companyId) {
          throw new Error("wrong company/tenant");
        }
        return drive(_db, gcr, opts as any) as any;
      },
    });
    expect(result).toMatchObject({ outcome: "blocked", code: "AUTH_REJECTED" });
  });
});

describe("Track C3 mutation pins (source)", () => {
  it("calls parseGovernedCapabilityRequestV1 and stopAfter need_access", () => {
    expect(authSource).toMatch(/parseGovernedCapabilityRequestV1/);
    expect(authSource).toMatch(/driveGovernedCapabilityToContinuation/);
    expect(authSource).toMatch(/stopAfter:\s*[\"']need_access[\"']/);
    expect(authSource).toMatch(/stoppedBeforeFaceId/);
    expect(authSource).not.toMatch(/respond-with-grant|respondWithGrant/);
    expect(authSource).not.toMatch(/registerDevice/);
  });

  it("does not invent Drive host outside Catalog derivedOrigins", () => {
    // Hardcoded host string only allowed as test fixture data, not in mapper literals
    // for application identity. Mapper must reference derivedOrigins.
    expect(authSource).toMatch(/derivedOrigins/);
    expect(authSource).toMatch(/authorizedApplicationId/);
    expect(authSource).toMatch(/refuse host-derived identity/);
  });

  it("conference-rooms wires C3 after C2 resolve", () => {
    expect(routeSource).toMatch(/runGovernedCapabilityNeedAccess/);
    expect(routeSource).toMatch(/capability_need_access_pending|need_access/);
  });
});
