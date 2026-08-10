/**
 * Subject labels (P2b slice 2, founder contract): the task title is a
 * SUBJECT, not speech. The canonical fixture is VAN-241's real title and the
 * founder's own compression of it.
 */
import { describe, expect, it } from "vitest";
import { deriveWorkSubject } from "../services/work-subject.js";

describe("deriveWorkSubject", () => {
  it("compresses the VAN-241 fixture to the founder's subject shape", () => {
    expect(
      deriveWorkSubject(
        "Look into why the organization view doesn’t refresh after new agents are created",
        "VAN-241",
      ),
    ).toBe("the organization view refresh issue");
  });

  it("handles the straight-apostrophe and other failure verbs", () => {
    expect(
      deriveWorkSubject("Investigate why the login page doesn't load after signup", null),
    ).toBe("the login page load issue");
    expect(deriveWorkSubject("why exports fail to render on mobile", null)).toBe(
      "the exports render issue",
    );
  });

  it("short titles become 'the ... work' without recitation", () => {
    expect(deriveWorkSubject("Fix the refresh bug", "BR-1")).toBe("the Fix the refresh bug work");
  });

  it("long uncompressible titles fall back to the identifier, never the full title", () => {
    const long =
      "Coordinate the migration of every customer workspace to the new billing region and update the runbooks accordingly";
    const subject = deriveWorkSubject(long, "OPS-77");
    expect(subject).toBe("the OPS-77 work");
    expect(subject).not.toContain("billing region");
  });

  it("nothing safe at all falls back to the delegated-work phrase", () => {
    expect(deriveWorkSubject(null, null)).toBe("the delegated work");
    expect(deriveWorkSubject("", null)).toBe("the delegated work");
    // IDs are stripped, not spoken — the residue is still a safe subject.
    expect(deriveWorkSubject("VAN-9 cleanup", null)).toBe("the cleanup work");
  });

  it("never exceeds the spoken cap", () => {
    const subject = deriveWorkSubject(
      `why the ${"very ".repeat(12)}long component doesn't render`,
      null,
    );
    expect(subject.length).toBeLessThanOrEqual(80);
  });
});
