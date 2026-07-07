/** How long a pending agent turn stays active before it expires (no approve). */
export const CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS = 12_000;

export type ConferenceRoomSpeakerTriggerKind = "human_message" | "agent_chain" | "system";

export type ConferenceRoomSpeakerRequest = {
  id: string;
  agentId: string;
  agentName: string;
  triggerKind: ConferenceRoomSpeakerTriggerKind;
  expiresAtMs: number;
};

/** Human @mentions and system actions stream immediately; agent chains wait for approval. */
export function shouldAutoApproveSpeakerRequest(
  triggerKind: ConferenceRoomSpeakerTriggerKind,
): boolean {
  return triggerKind === "human_message" || triggerKind === "system";
}

/** Use when the human @mentioned an advisor in their own message (not an agent @mention chain). */
export function humanDirectAdvisorSpeakerTrigger(): ConferenceRoomSpeakerTriggerKind {
  return "human_message";
}

/** Use when one agent's reply @mentions another agent (CEO ↔ advisor chains). */
export function agentChainSpeakerTrigger(): ConferenceRoomSpeakerTriggerKind {
  return "agent_chain";
}

export function formatAgentComposerWantingToRespondLabel(agentName: string): string {
  return `${agentName} is wanting to respond`;
}

export function formatAgentComposerRespondingLabel(agentName: string): string {
  return `${agentName} is responding`;
}

/** Pending speaker-gate row — agent is waiting for human approval. */
export function formatSpeakerGatePendingLabel(agentName: string): string {
  return formatAgentComposerWantingToRespondLabel(agentName);
}

/** @deprecated Prefer formatSpeakerGatePendingLabel — kept for older call sites. */
export function formatRaisedHandLabel(agentName: string): string {
  return formatSpeakerGatePendingLabel(agentName);
}

/** Remaining-time ratio (1 → full bar, 0 → expired) for the composer countdown underline. */
export function speakerGateCountdownProgress(
  remainingMs: number,
  totalMs: number = CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS,
): number {
  if (totalMs <= 0) return 0;
  return Math.max(0, Math.min(1, remainingMs / totalMs));
}
