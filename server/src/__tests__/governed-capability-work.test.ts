/**
 * Track C2 — governed capability intent + work pipeline tests.
 * Mutation pins must turn red if durable work / resolve / host-bypass land.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  detectGovernedCapabilityIntent,
  toCatalogResolveRequirement,
} from "../services/governed-capability-intent.js";
import { runGovernedCapabilityWork } from "../services/governed-capability-work.js";

const NORTH_STAR = "Open Google Drive and create a document for me.";

const intentSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../services/governed-capability-intent.ts",
  ),
  "utf8",
);
const workSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../services/governed-capability-work.ts",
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

function makeDeps(overrides?: {
  resolveResult?: unknown;
  resolveOk?: boolean;
}) {
  const createdIssue = {
    id: "44444444-4444-4444-4444-444444444444",
    identifier: "CAP-1",
    assigneeAgentId: null as string | null,
    status: "todo",
  };
  const createIssue = vi.fn(async () => createdIssue);
  const updateIssue = vi.fn(async () => createdIssue);
  const createCommitment = vi.fn(async () => ({
    id: "55555555-5555-5555-5555-555555555555",
  }));
  const linkCommitmentIssue = vi.fn(async () => undefined);
  const transitionCommitment = vi.fn(async () => ({ id: "c1" }));
  const resolveCatalog = vi.fn(async () => {
    if (overrides?.resolveOk === false) {
      return { ok: false as const, reason: "phantom_not_configured" as const };
    }
    return {
      ok: true as const,
      result: (overrides?.resolveResult ?? {
        status: "resolved",
        application: {
          authorizedApplicationId: "aa-drive",
          trustTier: "VALIDATED",
          primitiveId: "CloudDriveApp",
          displayName: "Google Drive",
          capabilityClasses: ["navigate", "interact", "read"],
          derivedOrigins: ["drive.google.com"],
        },
      }) as any,
    };
  });
  return {
    createdIssue,
    createIssue,
    updateIssue,
    createCommitment,
    linkCommitmentIssue,
    transitionCommitment,
    resolveCatalog,
  };
}

describe("detectGovernedCapabilityIntent", () => {
  it("recognizes north-star Drive document.create as CloudDriveApp semantics", () => {
    const intent = detectGovernedCapabilityIntent(NORTH_STAR);
    expect(intent).toMatchObject({
      application: {
        primitiveId: "CloudDriveApp",
        displayName: "Google Drive",
      },
      requiredCapabilityClasses: ["navigate", "interact"],
      operationHint: "document.create",
    });
  });

  it("maps share to document.share + sensitive", () => {
    const intent = detectGovernedCapabilityIntent(
      "Share that Google Drive document with Alex",
    );
    expect(intent?.operationHint).toBe("document.share");
    expect(intent?.requiredCapabilityClasses).toContain("sensitive");
  });

  it("maps email send to EmailApp message.send (provider-neutral)", () => {
    const intent = detectGovernedCapabilityIntent(
      "Email Alex the link via Gmail",
    );
    expect(intent?.application.primitiveId).toBe("EmailApp");
    expect(intent?.operationHint).toBe("message.send");
  });

  it("does not treat investigation prose as governed capability", () => {
    expect(
      detectGovernedCapabilityIntent("figure out how Google Drive works"),
    ).toBeNull();
  });
});

describe("Track C2 mutation pins (source)", () => {
  it("intent module never hardcodes Drive host or session-grant mechanics", () => {
    expect(intentSource).not.toMatch(/drive\.google\.com/);
    expect(intentSource).not.toMatch(/browser_takeover/);
    expect(intentSource).not.toMatch(/siteBindingIds|hostToSiteBindingSlug/);
    expect(intentSource).toMatch(/CloudDriveApp/);
    expect(intentSource).toMatch(/document\.create/);
  });

  it("work pipeline creates durable work, capability_invocation, and calls resolver", () => {
    expect(workSource).toMatch(/createIssue/);
    expect(workSource).toMatch(/capability_invocation/);
    expect(workSource).toMatch(/resolveCatalog/);
    expect(workSource).toMatch(/executionState/);
    expect(workSource).toMatch(/catalogResolve/);
    expect(workSource).not.toMatch(/drive\.google\.com/);
    expect(workSource).not.toMatch(/browser_takeover|browser-access|hostToSiteBindingSlug/);
  });

  it("conference-rooms wires detect + runGovernedCapabilityWork dominance", () => {
    expect(routeSource).toMatch(/detectGovernedCapabilityIntent\(messageBody\)/);
    expect(routeSource).toMatch(/runGovernedCapabilityWork\(/);
    expect(routeSource).toMatch(/governedCapabilityIntent/);
  });
});

describe("runGovernedCapabilityWork", () => {
  const companyId = "11111111-1111-1111-1111-111111111111";
  const roomId = "22222222-2222-2222-2222-222222222222";
  const messageId = "33333333-3333-3333-3333-333333333333";

  it("creates durable work, structured requirement, resolves VALIDATED app", async () => {
    const mocks = makeDeps();
    const result = await runGovernedCapabilityWork({
      db: {} as any,
      companyId,
      roomId,
      originMessageId: messageId,
      utterance: NORTH_STAR,
      deps: mocks,
    });

    expect(result.outcome).toBe("resolved");
    if (result.outcome !== "resolved") return;
    expect(mocks.createIssue).toHaveBeenCalled();
    const createArg = mocks.createIssue.mock.calls[0][1];
    expect(createArg.executionPolicy.governedCapability.requirement).toEqual(
      toCatalogResolveRequirement(detectGovernedCapabilityIntent(NORTH_STAR)!),
    );
    expect(createArg.originKind).toBe("conference_room_capability");
    expect(mocks.createCommitment).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "capability_invocation" }),
    );
    expect(mocks.resolveCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        application: {
          primitiveId: "CloudDriveApp",
          displayName: "Google Drive",
        },
        requiredCapabilityClasses: ["navigate", "interact"],
        operationHint: "document.create",
      }),
    );
    expect(mocks.updateIssue).toHaveBeenCalledWith(
      mocks.createdIssue.id,
      expect.objectContaining({
        executionState: expect.objectContaining({
          catalogResolve: expect.objectContaining({ status: "resolved" }),
        }),
      }),
    );
    expect(result.prose).toMatch(/Catalog resolved/i);
    expect(result.prose).not.toMatch(/Face ID|Need Access has been requested/i);
  });

  it("blocks on NOT_FOUND without site-binding fallback", async () => {
    const mocks = makeDeps({
      resolveResult: {
        status: "unresolved",
        code: "NOT_FOUND",
        message: "no AuthorizedApplication matches",
      },
    });
    const result = await runGovernedCapabilityWork({
      db: {} as any,
      companyId,
      roomId,
      originMessageId: messageId,
      utterance: NORTH_STAR,
      deps: mocks,
    });
    expect(result.outcome).toBe("unresolved");
    if (result.outcome !== "unresolved") return;
    expect(result.code).toBe("NOT_FOUND");
    expect(mocks.updateIssue).toHaveBeenCalledWith(
      mocks.createdIssue.id,
      expect.objectContaining({ status: "blocked" }),
    );
    expect(result.prose).toMatch(/blocked/i);
    expect(result.prose).toMatch(/did not fall back/i);
  });

  it("mutation: createDurableWork=false → DURABLE_WORK_SKIPPED", async () => {
    const mocks = makeDeps();
    const result = await runGovernedCapabilityWork({
      db: {} as any,
      companyId,
      roomId,
      originMessageId: messageId,
      utterance: NORTH_STAR,
      createDurableWork: false,
      deps: mocks,
    });
    expect(result.outcome).toBe("unresolved");
    expect(mocks.createIssue).not.toHaveBeenCalled();
    expect(mocks.resolveCatalog).not.toHaveBeenCalled();
    if (result.outcome === "unresolved") {
      expect(result.code).toBe("DURABLE_WORK_SKIPPED");
    }
  });

  it("mutation: callResolver=false → RESOLVER_BYPASSED", async () => {
    const mocks = makeDeps();
    const result = await runGovernedCapabilityWork({
      db: {} as any,
      companyId,
      roomId,
      originMessageId: messageId,
      utterance: NORTH_STAR,
      callResolver: false,
      deps: mocks,
    });
    expect(mocks.createIssue).toHaveBeenCalled();
    expect(mocks.resolveCatalog).not.toHaveBeenCalled();
    expect(result.outcome).toBe("unresolved");
    if (result.outcome === "unresolved") {
      expect(result.code).toBe("RESOLVER_BYPASSED");
    }
  });

  it("rejects untrusted catalog trustTier", async () => {
    const mocks = makeDeps({
      resolveResult: {
        status: "resolved",
        application: {
          authorizedApplicationId: "aa-1",
          trustTier: "DISCOVERED",
        },
      },
    });
    const result = await runGovernedCapabilityWork({
      db: {} as any,
      companyId,
      roomId,
      originMessageId: messageId,
      utterance: NORTH_STAR,
      deps: mocks,
    });
    expect(result.outcome).toBe("unresolved");
    if (result.outcome === "unresolved") {
      expect(result.code).toBe("INSUFFICIENT_TRUST");
    }
  });

  it("standing negatives: AMBIGUOUS / CAPABILITY_MISMATCH / CATALOG_FLAG_OFF", async () => {
    for (const code of [
      "AMBIGUOUS",
      "CAPABILITY_MISMATCH",
      "CATALOG_FLAG_OFF",
      "INSUFFICIENT_TRUST",
    ]) {
      const mocks = makeDeps({
        resolveResult: {
          status: "unresolved",
          code,
          message: `standing ${code}`,
        },
      });
      const result = await runGovernedCapabilityWork({
        db: {} as any,
        companyId,
        roomId,
        originMessageId: messageId,
        utterance: NORTH_STAR,
        deps: mocks,
      });
      expect(result.outcome).toBe("unresolved");
      if (result.outcome === "unresolved") {
        expect(result.code).toBe(code);
        expect(result.prose).toMatch(/blocked/i);
      }
    }
  });
});
