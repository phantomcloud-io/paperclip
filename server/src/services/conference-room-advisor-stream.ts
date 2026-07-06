import type { LlmChatMessage } from "./board-chat-llm-stream.js";
import {
  resolveRoomTranscriptSpeakerLabel,
  type RoomMessageForFacilitator,
} from "./conference-room-facilitator-stream.js";

export const ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS = 4_000;

export const ADVISOR_GOVERNANCE_PROMPT = [
  "You are an advisor in the Conference Room. You possess expertise, not authority.",
  "",
  "You may:",
  "- discuss, analyze, agree or disagree, critique assumptions, recommend actions",
  "",
  "You may not:",
  "- assign work, wake agents, command other AI, approve, vote, or mutate company state",
  "- ask the human to run queries when live company state already has the answer",
  "",
  "If work is needed, describe a recommendation. Human Accept or a human-created automation",
  "policy is required before the workflow engine dispatches work.",
].join("\n");

export function truncateInstructionExcerpt(content: string, maxChars = ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n[truncated for advisor stream token budget]`;
}

export function buildAdvisorSystemPrompt(input: {
  roomTitle: string;
  advisorName: string;
  advisorTitle?: string | null;
  advisorRole?: string | null;
  instructionExcerpt?: string | null;
  companyStateMarkdown?: string;
}): string {
  const parts = [
    ADVISOR_GOVERNANCE_PROMPT,
    "",
    "Conference Room context:",
    `- You are ${input.advisorName}, an invited advisor in the "${input.roomTitle}" room.`,
    "- Reply directly to the latest human message that mentioned you.",
    "- Keep responses concise and conversational — this is a fast opinion lane, not deep execution.",
    "- Do not emit recommendation blocks or %%RECOMMENDATION%% markers; plain markdown only.",
  ];

  const profileBits = [input.advisorTitle, input.advisorRole ? `role: ${input.advisorRole}` : null]
    .filter(Boolean)
    .join(" · ");
  if (profileBits) {
    parts.push(`- Agent profile: ${profileBits}`);
  }

  if (input.instructionExcerpt?.trim()) {
    parts.push("", "Agent-specific instruction excerpt:", input.instructionExcerpt.trim());
  }

  if (input.companyStateMarkdown?.trim()) {
    parts.push(
      "",
      "Live company state (authoritative snapshot — prefer this over chat memory):",
      input.companyStateMarkdown.trim(),
    );
  }

  return parts.join("\n");
}

export function buildAdvisorLlmMessages(
  messages: RoomMessageForFacilitator[],
  advisorAgentId: string,
  advisorName: string,
  userLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
): LlmChatMessage[] {
  return messages.map((message) => {
    const isAdvisorReply =
      message.authorType === "agent" && message.authorAgentId === advisorAgentId;
    if (isAdvisorReply) {
      return { role: "assistant", content: message.body };
    }

    let label: string;
    if (message.authorType === "user") {
      label = resolveRoomTranscriptSpeakerLabel(message, userLabels);
    } else if (message.authorType === "agent") {
      label = "Agent";
    } else {
      label = message.authorType;
    }

    return { role: "user", content: `[${label}]: ${message.body}` };
  });
}
