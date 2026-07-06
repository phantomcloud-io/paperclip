import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmChatMessage } from "./board-chat-llm-stream.js";

export function stripFacilitatorActionSignals(response: string): string {
  return response.replace(/%%ACTIONS%%[\s\S]*?%%\/ACTIONS%%/g, "").trim();
}

let boardSkillCache: string | null = null;

export function loadBoardConciergeSkill(): string {
  if (boardSkillCache) return boardSkillCache;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const skillPath = path.resolve(here, "../../../skills/paperclip-board/SKILL.md");
  try {
    let content = fs.readFileSync(skillPath, "utf-8");
    content = content.replace(/^---[\s\S]*?---\s*\n/, "");
    boardSkillCache = content;
    return content;
  } catch {
    return (
      "You are the CEO facilitator in the company Conference Room — a live multiplayer " +
      "governance space for humans and agents. Be conversational, strategic, and concise. " +
      "Answer room chat directly; do not describe APIs or ask the user to run heartbeats."
    );
  }
}

export function buildFacilitatorSystemPrompt(
  roomTitle: string,
  companyStateMarkdown?: string,
): string {
  const parts = [
    loadBoardConciergeSkill(),
    "",
    "Conference Room context:",
    `- You are the default CEO facilitator in the "${roomTitle}" room.`,
    "- Humans post in the room transcript; your replies appear as CEO messages in that same thread.",
    "- Reply directly to the latest human message. Do not mention internal issue IDs, PHA-9, or standing issues.",
    "- Answer company status, integration, blocker, and workload questions from Live company state when present.",
    "- Do not ask humans to run curl or inspect APIs for facts already listed in Live company state.",
    "- For assigned work, proposals, or specialist analysis, say you can route it — but normal chat is conversational.",
    "- If the human @mentions a seated domain advisor by name, do not answer on their behalf or claim they cannot respond here.",
    "  Seated advisors have their own fast reply lane; stay silent or add at most one short bridging sentence.",
    "- When recommending executable work, append a single recommendation block (human Accept dispatches via workflow engine):",
    "  %%RECOMMENDATION%%",
    '  {"title":"Short task title","description":"What to do","assigneeAgentName":"Repository Engineer","projectName":"Optional project","repoUrl":"https://github.com/org/repo.git","parentIssueIdentifier":"PHA-1015"}',
    "  %%/RECOMMENDATION%%",
    "  Use assigneeAgentName or assigneeRole (e.g. engineer), not assigneeAgentId. Optional: projectName (create/reuse), repoUrl (git workspace for new project), parentIssueIdentifier. Only one block per reply. Do not assign in prose.",
  ];

  if (companyStateMarkdown?.trim()) {
    parts.push(
      "",
      "Live company state (authoritative snapshot — prefer this over chat memory):",
      companyStateMarkdown.trim(),
    );
  }

  return parts.join("\n");
}

export type RoomMessageForFacilitator = {
  authorType: string;
  authorUserId: string | null;
  authorAgentId: string | null;
  body: string;
};

export function resolveRoomTranscriptSpeakerLabel(
  message: RoomMessageForFacilitator,
  userLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
): string {
  if (message.authorType === "user") {
    const userId = message.authorUserId;
    if (userId && userLabels) {
      const label =
        userLabels instanceof Map
          ? userLabels.get(userId)
          : (userLabels as Record<string, string>)[userId];
      if (typeof label === "string" && label.trim()) return label.trim();
    }
    return userId ?? "Human";
  }
  if (message.authorType === "agent") return "Agent";
  return message.authorType;
}

export function buildFacilitatorLlmMessages(
  messages: RoomMessageForFacilitator[],
  ceoAgentId: string,
  userLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
): LlmChatMessage[] {
  return messages.map((message) => {
    const isCeoReply =
      message.authorType === "agent" && message.authorAgentId === ceoAgentId;
    if (isCeoReply) {
      return { role: "assistant", content: message.body };
    }
    const label = resolveRoomTranscriptSpeakerLabel(message, userLabels);
    return { role: "user", content: `[${label}]: ${message.body}` };
  });
}
