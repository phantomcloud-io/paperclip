import { describe, expect, it } from "vitest";
import { normalizeModelForProvider } from "./constants.js";

describe("normalizeModelForProvider", () => {
  it("remaps retired Anthropic dated model ids", () => {
    expect(normalizeModelForProvider("anthropic", "claude-sonnet-4-20250514")).toBe(
      "claude-sonnet-4-6",
    );
  });

  it("passes through current model ids", () => {
    expect(normalizeModelForProvider("anthropic", "claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });
});
