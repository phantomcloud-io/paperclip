import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { versionRoutes } from "../routes/version.js";
import { resetServerInfoCacheForTests } from "../server-info.js";
import { serverVersion } from "../version.js";

function createApp() {
  const app = express();
  app.use("/version", versionRoutes());
  return app;
}

describe("GET /version", () => {
  const originalSha = process.env.PAPERCLIP_GIT_SHA;
  const originalShort = process.env.PAPERCLIP_GIT_SHA_SHORT;
  const originalSubject = process.env.PAPERCLIP_GIT_SUBJECT;
  const originalCommittedAt = process.env.PAPERCLIP_GIT_COMMITTED_AT;

  beforeEach(() => {
    resetServerInfoCacheForTests();
  });

  afterEach(() => {
    if (originalSha === undefined) delete process.env.PAPERCLIP_GIT_SHA;
    else process.env.PAPERCLIP_GIT_SHA = originalSha;
    if (originalShort === undefined) delete process.env.PAPERCLIP_GIT_SHA_SHORT;
    else process.env.PAPERCLIP_GIT_SHA_SHORT = originalShort;
    if (originalSubject === undefined) delete process.env.PAPERCLIP_GIT_SUBJECT;
    else process.env.PAPERCLIP_GIT_SUBJECT = originalSubject;
    if (originalCommittedAt === undefined) delete process.env.PAPERCLIP_GIT_COMMITTED_AT;
    else process.env.PAPERCLIP_GIT_COMMITTED_AT = originalCommittedAt;
    resetServerInfoCacheForTests();
  });

  it("publicly exposes the baked-in running SHA without any auth or redaction", async () => {
    process.env.PAPERCLIP_GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
    process.env.PAPERCLIP_GIT_SHA_SHORT = "0123456";
    process.env.PAPERCLIP_GIT_SUBJECT = "Ship the deploy gate";
    process.env.PAPERCLIP_GIT_COMMITTED_AT = "2026-08-10T12:00:00.000Z";
    resetServerInfoCacheForTests();

    const res = await request(createApp()).get("/version");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      version: serverVersion,
      source: "env",
      git: {
        available: true,
        fullSha: "0123456789abcdef0123456789abcdef01234567",
        shortSha: "0123456",
        subject: "Ship the deploy gate",
        committedAt: "2026-08-10T12:00:00.000Z",
        localChanges: {
          available: true,
          hasLocalChanges: false,
          stagedFileCount: 0,
          unstagedFileCount: 0,
          untrackedFileCount: 0,
        },
      },
    });
  });

  it("always responds 200 so the deploy health/version probe can reach it", async () => {
    delete process.env.PAPERCLIP_GIT_SHA;
    resetServerInfoCacheForTests();

    const res = await request(createApp()).get("/version");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.version).toBe(serverVersion);
    // Without a baked SHA the source is whatever the runtime could resolve
    // (a live checkout in dev, or "unavailable" in a bare image).
    expect(["env", "git", "unavailable"]).toContain(res.body.source);
  });
});
