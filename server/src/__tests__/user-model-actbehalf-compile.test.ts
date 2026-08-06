import { describe, expect, it } from "vitest";
import { resolveFacilitatorActOnBehalfForCompile } from "../services/user-model-actbehalf-compile.js";

describe("resolveFacilitatorActOnBehalfForCompile", () => {
  it("compiles on private room even when act-on-behalf capability is enabled", () => {
    expect(
      resolveFacilitatorActOnBehalfForCompile({
        roomKind: "private",
        actOnBehalfEnabled: true,
      }),
    ).toBe(false);
  });

  it("keeps act-on-behalf omit when room is multi_human and capability is on", () => {
    expect(
      resolveFacilitatorActOnBehalfForCompile({
        roomKind: "multi_human",
        actOnBehalfEnabled: true,
      }),
    ).toBe(true);
  });

  it("does not invent act-on-behalf when capability is off", () => {
    expect(
      resolveFacilitatorActOnBehalfForCompile({
        roomKind: "multi_human",
        actOnBehalfEnabled: false,
      }),
    ).toBe(false);
  });

  it("fails closed on underivable room kind when capability is on", () => {
    expect(
      resolveFacilitatorActOnBehalfForCompile({
        roomKind: undefined,
        actOnBehalfEnabled: true,
      }),
    ).toBe(true);
  });
});
