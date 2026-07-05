import { describe, expect, it, vi, beforeEach } from "vitest";

const getByKey = vi.fn();
const getConfig = vi.fn();

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => ({
    getByKey,
    getConfig,
  }),
}));

import {
  filterConfigSchemaForAgentUi,
  mergeAdapterDefaultsFromPlugin,
} from "../services/adapter-plugin-defaults.js";

describe("filterConfigSchemaForAgentUi", () => {
  it("returns schema unchanged when adapter has no defaultsFromPlugin", () => {
    const schema = {
      fields: [{ key: "phantomApiUrl", label: "URL", type: "text" as const }],
    };
    expect(filterConfigSchemaForAgentUi({ type: "claude_local" }, schema)).toBe(schema);
  });

  it("removes fields listed in defaultsFromPlugin.keys", () => {
    const schema = {
      fields: [
        { key: "phantomApiUrl", label: "URL", type: "text" as const },
        { key: "applicationClientId", label: "Client ID", type: "text" as const },
        { key: "timeoutSec", label: "Timeout", type: "number" as const },
      ],
    };
    expect(
      filterConfigSchemaForAgentUi(
        {
          type: "cursor_phantom_agent",
          defaultsFromPlugin: {
            pluginId: "phantomagent.plugin-paperclip",
            keys: ["phantomApiUrl", "applicationClientId", "applicationClientSecret"],
          },
        },
        schema,
      ),
    ).toEqual({
      fields: [{ key: "timeoutSec", label: "Timeout", type: "number" }],
    });
  });
});

describe("mergeAdapterDefaultsFromPlugin", () => {
  beforeEach(() => {
    getByKey.mockReset();
    getConfig.mockReset();
  });

  it("returns config unchanged when adapter has no defaultsFromPlugin", async () => {
    const config = { model: "auto" };
    await expect(
      mergeAdapterDefaultsFromPlugin({} as any, { type: "claude_local" }, config),
    ).resolves.toBe(config);
    expect(getByKey).not.toHaveBeenCalled();
  });

  it("fills missing keys from plugin instance config", async () => {
    getByKey.mockResolvedValue({ id: "plugin-row-1", pluginKey: "phantomagent.plugin-paperclip" });
    getConfig.mockResolvedValue({
      configJson: {
        phantomApiUrl: "https://api.phantomagent.io",
        applicationClientId: "paperclip-staging",
        applicationClientSecret: "secret",
      },
    });

    const merged = await mergeAdapterDefaultsFromPlugin(
      {} as any,
      {
        type: "cursor_phantom_agent",
        defaultsFromPlugin: {
          pluginId: "phantomagent.plugin-paperclip",
          keys: ["phantomApiUrl", "applicationClientId", "applicationClientSecret"],
        },
      },
      { timeoutSec: 600 },
    );

    expect(merged).toEqual({
      timeoutSec: 600,
      phantomApiUrl: "https://api.phantomagent.io",
      applicationClientId: "paperclip-staging",
      applicationClientSecret: "secret",
    });
  });

  it("does not overwrite agent-provided values", async () => {
    getByKey.mockResolvedValue({ id: "plugin-row-1", pluginKey: "phantomagent.plugin-paperclip" });
    getConfig.mockResolvedValue({
      configJson: {
        phantomApiUrl: "https://api.phantomagent.io",
        applicationClientId: "from-plugin",
      },
    });

    const merged = await mergeAdapterDefaultsFromPlugin(
      {} as any,
      {
        type: "cursor_phantom_agent",
        defaultsFromPlugin: {
          pluginId: "phantomagent.plugin-paperclip",
          keys: ["phantomApiUrl", "applicationClientId"],
        },
      },
      {
        phantomApiUrl: "https://override.example",
        applicationClientId: "",
      },
    );

    expect(merged.phantomApiUrl).toBe("https://override.example");
    expect(merged.applicationClientId).toBe("from-plugin");
  });

  it("returns config unchanged when plugin is not installed", async () => {
    getByKey.mockResolvedValue(null);
    const config = { timeoutSec: 1 };
    await expect(
      mergeAdapterDefaultsFromPlugin(
        {} as any,
        {
          type: "cursor_phantom_agent",
          defaultsFromPlugin: {
            pluginId: "phantomagent.plugin-paperclip",
            keys: ["phantomApiUrl"],
          },
        },
        config,
      ),
    ).resolves.toEqual(config);
  });
});
