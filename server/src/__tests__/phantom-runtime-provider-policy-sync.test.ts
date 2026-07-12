import { describe, expect, it } from "vitest";
import { buildRuntimeProviderPolicyBody } from "../services/phantom-runtime-provider-policy-sync.js";

describe("buildRuntimeProviderPolicyBody", () => {
  it("builds cursor runtime provider policy for Phantom sync", () => {
    const policy = buildRuntimeProviderPolicyBody({
      id: "rp-cursor-1",
      companyId: "co-1",
      provider: "cursor",
      status: "connected",
      secretId: "secret-1",
      config: {},
      isDefault: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      credentialRef: {
        provider: "cursor",
        integrationId: "rp-cursor-1",
        kind: "agent_runtime_api_key",
        externalRef: null,
        purpose: "agent_runtime",
      },
    });

    expect(policy).toEqual({
      version: 1,
      providerClass: "agent_runtime_provider",
      provider: "cursor",
      runtimeProviderVersion: 1,
      supportsModelSelection: false,
      agentRuntimeSlug: "cursor-agent",
      credentialRef: {
        provider: "paperclip",
        integrationId: "rp-cursor-1",
        kind: "agent_runtime_api_key",
        externalRef: null,
        purpose: "agent_runtime",
      },
      requireByok: true,
      allowAppOverride: false,
      status: "active",
    });
  });

  it("returns null for disconnected providers", () => {
    expect(
      buildRuntimeProviderPolicyBody({
        id: "rp-cursor-1",
        companyId: "co-1",
        provider: "cursor",
        status: "disconnected",
        secretId: null,
        config: {},
        isDefault: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentialRef: {
          provider: "cursor",
          integrationId: "rp-cursor-1",
          kind: "agent_runtime_api_key",
          externalRef: null,
          purpose: "agent_runtime",
        },
      }),
    ).toBeNull();
  });
});
