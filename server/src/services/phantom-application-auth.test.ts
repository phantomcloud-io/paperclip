import { describe, expect, it } from "vitest";
import { phantomApplicationId } from "./phantom-application-auth.js";

describe("phantomApplicationId", () => {
  it("returns ApplicationClient.clientId for OU / identity authority", () => {
    expect(
      phantomApplicationId({ applicationClientId: "paperclip-proxy" }),
    ).toBe("paperclip-proxy");
  });

  it("trims whitespace", () => {
    expect(
      phantomApplicationId({ applicationClientId: "  paperclip-proxy  " }),
    ).toBe("paperclip-proxy");
  });
});
