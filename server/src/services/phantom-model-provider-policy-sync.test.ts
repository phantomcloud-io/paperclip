import { describe, expect, it } from "vitest";
import type { CompanyModelProvider } from "@paperclipai/shared";
import { buildModelProviderPolicySet } from "./phantom-model-provider-policy-sync.js";

function provider(
  overrides: Partial<CompanyModelProvider> & Pick<CompanyModelProvider, "provider">,
): CompanyModelProvider {
  return {
    id: `int-${overrides.provider}`,
    companyId: "co-1",
    status: "connected",
    secretId: `sec-${overrides.provider}`,
    config: {},
    isDefault: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    credentialRef: {
      provider: overrides.provider,
      integrationId: `int-${overrides.provider}`,
      kind: "llm_api_key",
      externalRef: null,
      purpose: "llm",
    },
    ...overrides,
  };
}

describe("buildModelProviderPolicySet (CTO-004)", () => {
  it("syncs ALL connected providers, not just the default (codex→openai fix)", () => {
    const set = buildModelProviderPolicySet([
      provider({ provider: "anthropic", isDefault: true }),
      provider({ provider: "openai", isDefault: false }),
    ]);
    expect(set.policies.map((p) => p.provider).sort()).toEqual(["anthropic", "openai"]);
    expect(set.defaultProvider).toBe("anthropic");
    const openai = set.policies.find((p) => p.provider === "openai");
    expect(openai?.credentialRef.integrationId).toBe("int-openai");
    expect(openai?.requireByok).toBe(true);
  });

  it("excludes disconnected and unsupported providers", () => {
    const set = buildModelProviderPolicySet([
      provider({ provider: "anthropic", isDefault: true }),
      provider({ provider: "openai", status: "disconnected" }),
      provider({ provider: "bedrock" }), // supported model provider id, not yet in Phantom broker set
    ]);
    expect(set.policies.map((p) => p.provider)).toEqual(["anthropic"]);
    expect(set.defaultProvider).toBe("anthropic");
  });

  it("falls back to the first provider as default when none is marked default", () => {
    const set = buildModelProviderPolicySet([
      provider({ provider: "openai", isDefault: false }),
      provider({ provider: "anthropic", isDefault: false }),
    ]);
    expect(set.defaultProvider).toBe("openai");
    expect(set.policies).toHaveLength(2);
  });

  it("returns an empty set (→ policy delete) when nothing is connected", () => {
    const set = buildModelProviderPolicySet([]);
    expect(set.policies).toEqual([]);
    expect(set.defaultProvider).toBeNull();
  });
});
