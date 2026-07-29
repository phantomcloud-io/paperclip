import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProxyPluginJwt, verifyProxyPluginJwt } from "../proxy-auth-jwt.js";
import { createLocalAgentJwt, verifyLocalAgentJwt } from "../agent-auth-jwt.js";

describe("proxy plugin JWT", () => {
  const secretEnv = "PAPERCLIP_AGENT_JWT_SECRET";
  const ttlEnv = "PAPERCLIP_PROXY_PLUGIN_JWT_TTL_SECONDS";
  const instanceIdEnv = "PAPERCLIP_INSTANCE_ID";

  const originalEnv = {
    secret: process.env[secretEnv],
    ttl: process.env[ttlEnv],
    instanceId: process.env[instanceIdEnv],
  };

  beforeEach(() => {
    process.env[secretEnv] = "test-secret-proxy";
    process.env[ttlEnv] = "3600";
    delete process.env[instanceIdEnv];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalEnv.secret === undefined) delete process.env[secretEnv];
    else process.env[secretEnv] = originalEnv.secret;
    if (originalEnv.ttl === undefined) delete process.env[ttlEnv];
    else process.env[ttlEnv] = originalEnv.ttl;
    if (originalEnv.instanceId === undefined) delete process.env[instanceIdEnv];
    else process.env[instanceIdEnv] = originalEnv.instanceId;
  });

  it("creates and verifies a company-scoped token", () => {
    vi.setSystemTime(new Date("2026-07-28T00:00:00.000Z"));
    const token = createProxyPluginJwt("user-1", "company-1");
    expect(typeof token).toBe("string");

    const claims = verifyProxyPluginJwt(token!);
    expect(claims).toMatchObject({
      sub: "user-1",
      company_id: "company-1",
      typ: "proxy_plugin",
      iss: "paperclip",
      aud: "proxy-plugin",
    });
  });

  it("rejects expired tokens", () => {
    vi.setSystemTime(new Date("2026-07-28T00:00:00.000Z"));
    const token = createProxyPluginJwt("user-1", "company-1");
    vi.setSystemTime(new Date("2026-07-29T00:00:01.000Z"));
    expect(verifyProxyPluginJwt(token!)).toBeNull();
  });

  it("rejects tokens signed for another company", () => {
    vi.setSystemTime(new Date("2026-07-28T00:00:00.000Z"));
    const token = createProxyPluginJwt("user-1", "company-A");
    // Tamper company_id claim while keeping company-A signature — verify must fail.
    const [h, , s] = token!.split(".");
    const claims = JSON.parse(Buffer.from(token!.split(".")[1], "base64url").toString("utf8"));
    claims.company_id = "company-B";
    const forged = `${h}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${s}`;
    expect(verifyProxyPluginJwt(forged)).toBeNull();
  });

  it("does not verify as an agent JWT (and vice versa)", () => {
    vi.setSystemTime(new Date("2026-07-28T00:00:00.000Z"));
    const proxyToken = createProxyPluginJwt("user-1", "company-1");
    const agentToken = createLocalAgentJwt("agent-1", "company-1", "claude_local", "run-1");
    expect(verifyLocalAgentJwt(proxyToken!)).toBeNull();
    expect(verifyProxyPluginJwt(agentToken!)).toBeNull();
  });

  it("returns null when secret is missing", () => {
    process.env[secretEnv] = "";
    expect(createProxyPluginJwt("user-1", "company-1")).toBeNull();
    expect(verifyProxyPluginJwt("a.b.c")).toBeNull();
  });
});
