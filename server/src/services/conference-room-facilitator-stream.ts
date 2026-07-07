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
  knowledgeMarkdown?: string,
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
    "- When Relevant Company Knowledge is present, use it for wiki/docs facts and cite the `path` (e.g. wiki/...).",
    "- Do not invent wiki content when knowledge excerpts are empty — say what is missing instead.",
    "- For assigned work, proposals, or specialist analysis, say you can route it — but normal chat is conversational.",
    "- If the human @mentions a seated domain advisor by name, do not answer on their behalf or claim they cannot respond here.",
    "  Seated advisors have their own fast reply lane; stay silent or add at most one short bridging sentence.",
    "- When recommending executable work, append a single recommendation block (human Accept dispatches via workflow engine):",
    "  %%RECOMMENDATION%%",
    '  {"title":"Short task title","description":"What to do","assigneeAgentName":"Repository Engineer","projectName":"Optional project","repoUrl":"https://github.com/org/repo.git","parentIssueIdentifier":"PHA-1015"}',
    "  %%/RECOMMENDATION%%",
    "  Use assigneeAgentName or assigneeRole (e.g. engineer), not assigneeAgentId. Optional: projectName (create/reuse), repoUrl (git workspace for new project), parentIssueIdentifier. Only one block per reply. Do not assign in prose.",
    "- When durable company knowledge should be recorded (decision, runbook, architecture) and is missing from Relevant Company Knowledge:",
    "  Say briefly it is worth capturing — do not draft the full wiki page in chat.",
    "  Append one knowledge_update recommendation (human Accept creates a Wiki Maintainer task):",
    "  %%RECOMMENDATION%%",
    '  {"kind":"knowledge_update","title":"Capture decision: short title","description":"What to record and why","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/decisions/example.md","entryType":"decision_log","sourceExcerpt":"Short quote from this conversation"}',
    "  %%/RECOMMENDATION%%",
    "  entryType: decision_log | concept | runbook | other. Do not call sync or write tools from chat.",
  ];

  if (companyStateMarkdown?.trim()) {
    parts.push(
      "",
      "Live company state (authoritative snapshot — prefer this over chat memory):",
      companyStateMarkdown.trim(),
    );
  }

  if (knowledgeMarkdown?.trim()) {
    parts.push("", knowledgeMarkdown.trim());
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
