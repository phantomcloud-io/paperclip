import { describe, expect, it } from "vitest";
import { formatTeamStaffingReceiptBody } from "./team-staffing-from-recommendation.js";

describe("formatTeamStaffingReceiptBody", () => {
  it("names every seat when all are new", () => {
    const body = formatTeamStaffingReceiptBody({
      title: "Launch eng pod",
      members: [
        { id: "a1", name: "Repository Engineer", role: "engineer", title: null, created: true },
        { id: "a2", name: "Product Partner", role: "pm", title: null, created: true },
      ],
    });
    expect(body).toContain("Launch eng pod");
    expect(body).toContain("Repository Engineer");
    expect(body).toContain("Product Partner");
    expect(body).toContain("Onboarded");
  });
});
