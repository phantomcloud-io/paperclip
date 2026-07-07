import { describe, expect, it } from "vitest";
import {
  CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS,
  agentChainSpeakerTrigger,
  formatAgentComposerRespondingLabel,
  formatAgentComposerWantingToRespondLabel,
  formatRaisedHandLabel,
  formatSpeakerGatePendingLabel,
  humanDirectAdvisorSpeakerTrigger,
  shouldAutoApproveSpeakerRequest,
  speakerGateCountdownProgress,
} from "./conference-room-speaker-gate.js";

describe("conference-room-speaker-gate", () => {
  it("auto-approves human and system triggers", () => {
    expect(shouldAutoApproveSpeakerRequest("human_message")).toBe(true);
    expect(shouldAutoApproveSpeakerRequest("system")).toBe(true);
    expect(shouldAutoApproveSpeakerRequest("agent_chain")).toBe(false);
  });

  it("formats composer activity labels for wanting to respond vs responding", () => {
    expect(formatAgentComposerWantingToRespondLabel("CTO")).toBe("CTO is wanting to respond");
    expect(formatAgentComposerRespondingLabel("CTO")).toBe("CTO is responding");
    expect(formatSpeakerGatePendingLabel("CTO")).toBe("CTO is wanting to respond");
    expect(formatRaisedHandLabel("CTO")).toBe("CTO is wanting to respond");
  });

  it("uses a short TTL", () => {
    expect(CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS).toBe(12_000);
  });

  it("computes countdown progress for the underline bar", () => {
    const total = CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS;
    expect(speakerGateCountdownProgress(total, total)).toBe(1);
    expect(speakerGateCountdownProgress(total / 2, total)).toBe(0.5);
    expect(speakerGateCountdownProgress(0, total)).toBe(0);
  });

  it("exposes trigger helpers for human-direct vs agent-chain lanes", () => {
    expect(humanDirectAdvisorSpeakerTrigger()).toBe("human_message");
    expect(agentChainSpeakerTrigger()).toBe("agent_chain");
  });
});
