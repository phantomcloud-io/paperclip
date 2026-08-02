import { describe, expect, it } from "vitest";
import {
  BRAINSTORM_SESSION_DURATION_MS,
  filterRecommendationForMode,
  formatBrainstormCountdown,
  isCaptureRecommendation,
  isExecutionRecommendation,
  isStructuralRecommendation,
  recommendationKindLabel,
  resolveBrainstormExpiresAtMs,
} from "./conference-room-modes.js";
import { parseRoomRecommendation } from "./conference-room-recommendations.js";

describe("conference-room-modes", () => {
  it("labels recommendation kinds", () => {
    expect(recommendationKindLabel("task")).toBe("Recommendation");
    expect(recommendationKindLabel("knowledge_update")).toBe("Knowledge update");
    expect(recommendationKindLabel("brainstorm_summary")).toBe("Brainstorm summary");
    expect(recommendationKindLabel("organization_change")).toBe("");
  });

  it("classifies execution vs capture vs structural recommendations", () => {
    expect(isExecutionRecommendation({ kind: "task" })).toBe(true);
    expect(isExecutionRecommendation({ kind: undefined })).toBe(true);
    expect(isExecutionRecommendation({ kind: "knowledge_update" })).toBe(false);
    expect(isExecutionRecommendation({ kind: "organization_change" })).toBe(false);
    expect(isStructuralRecommendation({ kind: "organization_change" })).toBe(true);
    expect(isStructuralRecommendation({ kind: "task" })).toBe(false);
    expect(isCaptureRecommendation({ kind: "brainstorm_summary" })).toBe(true);
  });

  it("filters task recommendations in brainstorm mode but keeps organization_change", () => {
    const task = { title: "Build migration" };
    const orgChange = {
      title: "Create Mobile project",
      kind: "organization_change" as const,
      action: "create_project" as const,
      projectName: "Mobile",
    };
    const capture = { title: "Capture idea", kind: "brainstorm_summary" as const };
    expect(filterRecommendationForMode(task, "brainstorm")).toBeNull();
    expect(filterRecommendationForMode(orgChange, "brainstorm")).toEqual(orgChange);
    expect(filterRecommendationForMode(capture, "brainstorm")).toEqual(capture);
    expect(filterRecommendationForMode(task, "discussion")).toEqual(task);
  });

  it("resolves brainstorm countdown expiry", () => {
    const startedAt = "2026-07-07T12:00:00.000Z";
    const expiresAt = "2026-07-07T12:30:00.000Z";
    expect(resolveBrainstormExpiresAtMs(expiresAt, startedAt)).toBe(new Date(expiresAt).getTime());
    expect(resolveBrainstormExpiresAtMs(null, startedAt)).toBe(
      new Date(startedAt).getTime() + BRAINSTORM_SESSION_DURATION_MS,
    );
    expect(formatBrainstormCountdown(29 * 60 * 1000 + 32 * 1000)).toBe("29:32");
  });

  it("parses brainstorm_summary recommendation blocks", () => {
    const raw = [
      "Worth archiving this session.",
      "",
      "%%RECOMMENDATION%%",
      '{"kind":"brainstorm_summary","title":"Capture brainstorm: knowledge layer","assigneeAgentName":"Wiki Maintainer"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation?.kind).toBe("brainstorm_summary");
  });
});
