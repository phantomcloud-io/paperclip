import { describe, expect, it } from "vitest";
import {
  buildSessionOpenBrief,
  formatOpenInvestigationLabel,
  founderFirstName,
} from "../services/conference-room-session-open.js";

describe("conference-room-session-open", () => {
  const morning = new Date("2026-08-03T10:00:00");

  describe("founderFirstName", () => {
    it("takes the first name token", () => {
      expect(founderFirstName("Ben Smith")).toBe("Ben");
    });

    it("rejects emails", () => {
      expect(founderFirstName("ben@example.com")).toBeNull();
    });
  });

  describe("formatOpenInvestigationLabel", () => {
    it("appends investigation when missing", () => {
      expect(formatOpenInvestigationLabel("CI/CD")).toBe("CI/CD investigation");
    });

    it("keeps investigation phrasing without a leading article", () => {
      expect(formatOpenInvestigationLabel("the CI/CD investigation")).toBe(
        "CI/CD investigation",
      );
    });

    it("rejects backend jargon", () => {
      expect(formatOpenInvestigationLabel("paperclip board issue")).toBeNull();
    });
  });

  describe("buildSessionOpenBrief", () => {
    it("empty signals → generic CoS ask", () => {
      const brief = buildSessionOpenBrief({ now: morning });
      expect(brief.body).toBe("Morning. What are we working on today?");
      expect(brief.voiceDisposition).toBe("listen");
      expect(brief.usedSignals.openInvestigationCount).toBe(0);
      expect(brief.usedSignals.pendingApprovalsCount).toBeNull();
      expect(brief.body.toLowerCase()).not.toContain("paperclip");
      expect(brief.body.toLowerCase()).not.toContain("approval");
    });

    it("name only still fails closed to generic ask", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        now: morning,
      });
      expect(brief.body).toBe("Morning, Ben. What are we working on today?");
      expect(brief.usedSignals.hasName).toBe(true);
    });

    it("open job present → named investigation", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        openInvestigationTitles: ["CI/CD"],
        now: morning,
      });
      expect(brief.body).toContain("Morning, Ben.");
      expect(brief.body).toContain("CI/CD investigation");
      expect(brief.body).toMatch(/still waiting/i);
      expect(brief.body).toMatch(/tackle while that's running/i);
      expect(brief.usedSignals.openInvestigationCount).toBe(1);
      expect(brief.body.toLowerCase()).not.toContain("paperclip");
      expect(brief.body.toLowerCase()).not.toContain("board");
      expect(brief.body.toLowerCase()).not.toMatch(/\bissue\b/);
    });

    it("never fabricates approval counts when unknown", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        pendingApprovalsCount: null,
        now: morning,
      });
      expect(brief.body).toBe("Morning, Ben. What are we working on today?");
      expect(brief.body.toLowerCase()).not.toContain("approval");
      expect(brief.usedSignals.pendingApprovalsCount).toBeNull();
    });

    it("mentions a real pending approvals count only", () => {
      const brief = buildSessionOpenBrief({
        pendingApprovalsCount: 2,
        now: morning,
      });
      expect(brief.body).toContain("2 approvals waiting");
      expect(brief.body).toMatch(/most important today/i);
      expect(brief.usedSignals.pendingApprovalsCount).toBe(2);
    });

    it("does not invent a non-zero count from zero", () => {
      const brief = buildSessionOpenBrief({
        pendingApprovalsCount: 0,
        workingContextProjectName: "Phantom Agent",
        now: morning,
      });
      expect(brief.body.toLowerCase()).not.toMatch(/\d+\s+approvals?/);
      expect(brief.body).toContain("Phantom Agent");
      expect(brief.usedSignals.pendingApprovalsCount).toBe(0);
    });

    it("working context alone is an honest thin signal", () => {
      const brief = buildSessionOpenBrief({
        workingContextProjectName: "Marketing",
        now: morning,
      });
      expect(brief.body).toContain("focused on Marketing");
      expect(brief.body).toMatch(/What are we working on today\?$/);
    });
  });
});
