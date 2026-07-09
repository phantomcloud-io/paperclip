// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY,
  SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY,
  presentationTitleForDetailLevel,
  recoveryKindHeadline,
  systemNoticeBodyForDetailLevel,
  systemNoticeWhyForDetailLevel,
} from "./recovery-presentations";

describe("recovery-presentations", () => {
  it("translates missing disposition titles for founders", () => {
    expect(presentationTitleForDetailLevel("Missing issue disposition", "founder")).toBe(
      "The AI needs guidance on what to do next",
    );
    expect(presentationTitleForDetailLevel("Missing issue disposition", "operator")).toBe(
      "Missing issue disposition",
    );
  });

  it("translates successful-run handoff bodies for founders", () => {
    expect(systemNoticeBodyForDetailLevel(SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY, "founder")).toContain(
      "didn't update the task status",
    );
    expect(systemNoticeWhyForDetailLevel(SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY, "founder")).toContain(
      "occasionally happens",
    );
    expect(systemNoticeBodyForDetailLevel(SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY, "operator")).toBe(
      SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY,
    );
  });

  it("translates recovery card headlines for founders", () => {
    const headline = recoveryKindHeadline(
      "missing_disposition",
      "This task's run finished, but no next step was chosen.",
      "founder",
    );
    expect(headline).toContain("didn't choose what should happen next");
  });
});
