import { beforeEach, describe, expect, it, vi } from "vitest";

const mockResolveSecretValue = vi.hoisted(() => vi.fn());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    resolveSecretValue: mockResolveSecretValue,
    rotate: vi.fn(),
    create: vi.fn(),
  }),
}));

vi.mock("../services/phantom-model-provider-policy-sync.js", () => ({
  syncPhantomModelProviderPolicyForCompany: vi.fn(),
}));

import {
  hasDirectModelCredentials,
  modelProviderService,
} from "../services/model-providers.js";

type ProviderRow = {
  id: string;
  companyId: string;
  provider: string;
  status: string;
  secretId: string | null;
  config: Record<string, unknown>;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
};

function providerRow(partial: Partial<ProviderRow> & Pick<ProviderRow, "provider">): ProviderRow {
  return {
    id: partial.id ?? `row-${partial.provider}`,
    companyId: partial.companyId ?? "company-1",
    provider: partial.provider,
    status: partial.status ?? "connected",
    secretId: partial.secretId === undefined ? `secret-${partial.provider}` : partial.secretId,
    config: partial.config ?? {},
    isDefault: partial.isDefault ?? false,
    createdAt: partial.createdAt ?? new Date("2026-01-01T00:00:00Z"),
    updatedAt: partial.updatedAt ?? new Date("2026-01-01T00:00:00Z"),
  };
}

function makeDb(opts: {
  company?: {
    preferredDefaultProvider?: string;
    preferredDefaultModel?: string;
  } | null;
  providers?: ProviderRow[];
}) {
  const company =
    opts.company === null
      ? null
      : {
          preferredDefaultProvider: opts.company?.preferredDefaultProvider ?? "openai",
          preferredDefaultModel: opts.company?.preferredDefaultModel ?? "gpt-4o",
        };
  const providers = opts.providers ?? [];

  const db: any = {
    select: vi.fn((selection?: Record<string, unknown>) => {
      const isCompanyQuery =
        selection != null &&
        ("preferredDefaultProvider" in selection || "preferredDefaultModel" in selection);

      if (isCompanyQuery) {
        return {
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => (company ? [company] : [])),
            })),
          })),
        };
      }

      return {
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(async () => providers),
          })),
        })),
      };
    }),
  };
  return db;
}

describe("resolveCompanyDefaultModel precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveSecretValue.mockResolvedValue("sk-test");
  });

  it("1. explicit request wins over connected and company preferred", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [
        providerRow({
          provider: "anthropic",
          isDefault: true,
          config: { defaultModel: "claude-sonnet-4-6" },
        }),
      ],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1", {
      explicit: { provider: "openai", model: "gpt-4.1" },
      agentModel: "claude-opus-4-1",
    });
    expect(result).toEqual({
      provider: "openai",
      model: "gpt-4.1",
      resolvedBy: "explicit",
    });
  });

  it("2. agent override wins over connected provider default", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [
        providerRow({
          provider: "anthropic",
          isDefault: true,
          config: { defaultModel: "claude-sonnet-4-6" },
        }),
      ],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1", {
      agentModel: "claude-opus-4-1",
    });
    expect(result).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-1",
      resolvedBy: "agent",
    });
  });

  it("3. connected provider default wins over company preferred", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [
        providerRow({
          provider: "anthropic",
          isDefault: true,
          config: { defaultModel: "claude-sonnet-4-6" },
        }),
      ],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1");
    expect(result).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      resolvedBy: "connected_provider",
    });
  });

  it("4. company preferred default when no Connect Provider", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4.1" },
      providers: [],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1");
    expect(result).toEqual({
      provider: "openai",
      model: "gpt-4.1",
      resolvedBy: "company_preferred",
    });
  });

  it("5. system default when company row missing preferred columns", async () => {
    const db = makeDb({
      company: null,
      providers: [],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1");
    expect(result).toEqual({
      provider: "openai",
      model: "gpt-4o",
      resolvedBy: "system_default",
    });
  });

  it("day-0: no Connect Provider returns company preferred openai/gpt-4o", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [],
    });
    const result = await modelProviderService(db).resolveCompanyDefaultModel("company-1");
    expect(result).toMatchObject({
      provider: "openai",
      model: "gpt-4o",
      resolvedBy: "company_preferred",
    });
  });
});

describe("resolveDefaultForConcierge platform path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns company preferred intent without credentials on day-0", async () => {
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [],
    });
    const result = await modelProviderService(db).resolveDefaultForConcierge("company-1");
    expect(result).toEqual({ provider: "openai", model: "gpt-4o" });
    expect(hasDirectModelCredentials(result)).toBe(false);
  });

  it("returns credentials when Connect Provider is connected", async () => {
    mockResolveSecretValue.mockResolvedValue("sk-live");
    const row = providerRow({
      provider: "openai",
      isDefault: true,
      config: { defaultModel: "gpt-4o" },
    });
    const db = makeDb({
      company: { preferredDefaultProvider: "openai", preferredDefaultModel: "gpt-4o" },
      providers: [row],
    });
    const result = await modelProviderService(db).resolveDefaultForConcierge("company-1");
    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-4o");
    expect(result.apiKey).toBe("sk-live");
    expect(hasDirectModelCredentials(result)).toBe(true);
  });
});
