import { describe, expect, it } from "vitest";
import {
  buildSessionOpenBrief,
  formatHumanWorkLabel,
  formatOpenInvestigationLabel,
  formatOpenTaskLabel,
  founderFirstName,
  isReusableSessionOpenMessage,
  isSessionOpenGreetingMessage,
  resolveGreetingKind,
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

  describe("formatHumanWorkLabel", () => {
    it("strips leading Unblock VAN-94: and returns meaning", () => {
      expect(
        formatHumanWorkLabel("Unblock VAN-94: ship Nest grant-bound content-read"),
      ).toBe("ship Nest grant-bound content-read");
    });

    it("strips embedded identifiers", () => {
      expect(formatHumanWorkLabel("Fix PHA-391 browser auth")).toBe("Fix browser auth");
    });

    it("rejects identifier-only titles", () => {
      expect(formatHumanWorkLabel("VAN-94")).toBeNull();
    });

    it("rejects backend jargon", () => {
      expect(formatHumanWorkLabel("paperclip board issue")).toBeNull();
    });
  });

  describe("formatOpenInvestigationLabel", () => {
    it("humanizes look-into queries and appends investigation", () => {
      expect(
        formatOpenInvestigationLabel(
          "Look into why we chose AgentTags for agents. Get back to me when you know. don’t create a task",
        ),
      ).toBe("why we chose AgentTags for agents investigation");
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

  describe("formatOpenTaskLabel", () => {
    it("never leads with ticket ids", () => {
      expect(formatOpenTaskLabel("Unblock VAN-94: ship Nest grant-bound content-read")).toBe(
        "ship Nest grant-bound content-read",
      );
    });

    it("rejects backend jargon", () => {
      expect(formatOpenTaskLabel("open the board issue")).toBeNull();
    });
  });

  describe("buildSessionOpenBrief", () => {
    it("empty signals → generic CoS ask", () => {
      const brief = buildSessionOpenBrief({ now: morning });
      expect(brief.body).toBe("Morning. What are we working on today?");
      expect(brief.voiceDisposition).toBe("listen");
      expect(brief.usedSignals.openInvestigationCount).toBe(0);
      expect(brief.usedSignals.openTaskCount).toBe(0);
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

    it("open job present → named investigation without robot inventory", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        openInvestigationTitles: ["CI/CD"],
        now: morning,
      });
      expect(brief.body).toContain("Morning, Ben.");
      expect(brief.body).toContain("CI/CD investigation");
      expect(brief.body).toMatch(/still looking into/i);
      expect(brief.body).toMatch(/tackle while that's running/i);
      expect(brief.usedSignals.openInvestigationCount).toBe(1);
      expect(brief.body.toLowerCase()).not.toContain("paperclip");
      expect(brief.body.toLowerCase()).not.toContain("board");
      expect(brief.body.toLowerCase()).not.toMatch(/\bissue\b/);
    });

    it("open assigned task → meaning-first, no ticket id", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        openTaskTitles: ["Unblock VAN-94: ship Nest grant-bound content-read"],
        now: morning,
      });
      expect(brief.body).toContain("Morning, Ben.");
      expect(brief.body).toMatch(/biggest thing still open/i);
      expect(brief.body).toContain("ship Nest grant-bound content-read");
      expect(brief.body).toMatch(/still today's priority/i);
      expect(brief.body).not.toMatch(/VAN-94/i);
      expect(brief.body.toLowerCase()).not.toContain("investigation");
      expect(brief.body.toLowerCase()).not.toMatch(/\bissue\b/);
      expect(brief.usedSignals.openTaskCount).toBe(1);
    });

    it("recently completed investigation → while you were away", () => {
      const brief = buildSessionOpenBrief({
        founderDisplayName: "Ben",
        recentlyCompletedInvestigationTitles: ["why we chose AgentTags"],
        now: morning,
      });
      expect(brief.body).toMatch(/while you were away/i);
      expect(brief.body).toMatch(/finished looking into/i);
      expect(brief.body).toMatch(/where would you like to go next/i);
      expect(brief.usedSignals.recentlyCompletedInvestigationCount).toBe(1);
    });

    it("investigations win over open tasks for waiting framing", () => {
      const brief = buildSessionOpenBrief({
        openInvestigationTitles: ["CI/CD"],
        openTaskTitles: ["Gate C — Access Browser Drive"],
        now: morning,
      });
      expect(brief.body).toMatch(/still looking into/i);
      expect(brief.body).toContain("CI/CD investigation");
      expect(brief.body).not.toContain("Gate C");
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

    it("NEVER speaks the approvals count: it contradicts the Approvals page (founder ruling, P2b slice 2)", () => {
      // The count tallies pending issue-thread interactions, which is not
      // the projection the Approvals page renders. Until P3 unifies them,
      // the greeting must not cite a number the page will contradict.
      const brief = buildSessionOpenBrief({
        pendingApprovalsCount: 2,
        now: morning,
      });
      expect(brief.body.toLowerCase()).not.toMatch(/approvals?/);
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

  describe("resolveGreetingKind", () => {
    it("first_use until intro delivered", () => {
      expect(
        resolveGreetingKind({ firstUseIntroDelivered: false, unansweredGreeting: false }),
      ).toBe("first_use");
      expect(
        resolveGreetingKind({ firstUseIntroDelivered: false, unansweredGreeting: true }),
      ).toBe("first_use");
    });

    it("soft_reopen when intro done and last line unanswered", () => {
      expect(
        resolveGreetingKind({ firstUseIntroDelivered: true, unansweredGreeting: true }),
      ).toBe("soft_reopen");
    });

    it("session_open when intro done and last line answered", () => {
      expect(
        resolveGreetingKind({ firstUseIntroDelivered: true, unansweredGreeting: false }),
      ).toBe("session_open");
    });
  });

  describe("isSessionOpenGreetingMessage", () => {
    it("recognizes sessionOpen metadata", () => {
      expect(isSessionOpenGreetingMessage({ metadata: { sessionOpen: true } })).toBe(true);
      expect(isSessionOpenGreetingMessage({ metadata: { voiceDisposition: "listen" } })).toBe(
        false,
      );
      expect(isReusableSessionOpenMessage({ metadata: { sessionOpen: true } })).toBe(true);
    });
  });

  describe("buildSessionOpenBrief greeting modes", () => {
    it("first_use is company-framed Proxy intro without ticket jargon", () => {
      const brief = buildSessionOpenBrief(
        { founderDisplayName: "Ben", now: morning },
        { greetingKind: "first_use" },
      );
      expect(brief.greetingKind).toBe("first_use");
      expect(brief.hideInTranscript).toBe(true);
      expect(brief.body).toMatch(/I'm Proxy/i);
      expect(brief.body).toMatch(/build and run your projects and companies/i);
      expect(brief.body).toMatch(/trying to accomplish/i);
      expect(brief.body.toLowerCase()).not.toMatch(/\bissue\b/);
    });

    it("soft_reopen is short and can name open work meaning", () => {
      const brief = buildSessionOpenBrief(
        {
          founderDisplayName: "Ben",
          openTaskTitles: ["Unblock VAN-94: ship Nest grant-bound content-read"],
          now: morning,
        },
        { greetingKind: "soft_reopen" },
      );
      expect(brief.greetingKind).toBe("soft_reopen");
      expect(brief.hideInTranscript).toBe(true);
      expect(brief.body).toMatch(/Still here/i);
      expect(brief.body).not.toMatch(/VAN-94/i);
      expect(brief.body).toMatch(/Nest grant-bound content-read/i);
    });

    it("session_open hides transcript and keeps meaning-first copy", () => {
      const brief = buildSessionOpenBrief(
        {
          founderDisplayName: "Ben",
          openTaskTitles: ["Gate C — Access Browser Drive"],
          now: morning,
        },
        { greetingKind: "session_open" },
      );
      expect(brief.greetingKind).toBe("session_open");
      expect(brief.hideInTranscript).toBe(true);
      expect(brief.body).toMatch(/biggest thing still open/i);
    });
  });
});
