import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ConversationMode, RoomPresenceParticipant } from "@paperclipai/shared";
import {
  buildActOnBehalfPromptSection,
  formatAccessibleRoomsForPrompt,
  readRoomCompletionSummaryPrompt,
  readRoomRecommendation,
  type FacilitatorAccessibleRoom,
} from "@paperclipai/shared";
import type { LlmChatMessage } from "./board-chat-llm-stream.js";
import { isParticipleLike } from "./participle-heuristics.js";

export function formatRoomPresenceForPrompt(
  participants: ReadonlyArray<Pick<RoomPresenceParticipant, "name" | "userId">>,
): string {
  const lines = [
    "Humans presently in this room (live presence — authoritative):",
  ];

  if (participants.length === 0) {
    lines.push("- No humans are connected via live presence right now.");
  } else {
    for (const participant of participants) {
      const label = participant.name?.trim() || participant.userId;
      lines.push(`- ${label}`);
    }
  }

  lines.push(
    "- Only people listed above count as present — never describe absent people as \"in the room\" or part of the audience.",
    "- Do not mention absent people at all (not even to note they are absent) unless the human explicitly named them in the latest message.",
    "- Answer the humans who are here; do not tailor replies to people who are not connected.",
    "- If the transcript states someone is not in the room, ignore them entirely for this reply.",
  );

  return lines.join("\n");
}

export function stripFacilitatorActionSignals(response: string): string {
  return response.replace(/%%ACTIONS%%[\s\S]*?%%\/ACTIONS%%/g, "").trim();
}

let boardSkillCache: string | null = null;
let conferenceRoomFacilitatorSkillCache: string | null = null;

/**
 * Always injected into live facilitator chat (not only day-0 SOUL.md).
 * Existing companies keep stale agent SOUL files; this block still applies on deploy.
 * Keep compact — every room turn pays this token cost.
 */
export function loadProxyOperatingPrinciplesForFacilitator(): string {
  return [
    "Operating contracts (authoritative — override soft helpdesk habits):",
    "- First fork — investigate vs work: is the founder asking to DISCOVER something or PRODUCE something?",
    "  Discover → investigate → return answer → done. A question creates an investigation, NOT a task.",
    "  Produce → organize → recommend → Accept → delegate → deliver.",
    "- Delegation outranks self-investigation: when the founder directs work at another actor — a team, a role, or a named teammate",
    "  (\"have the team look into…\", \"ask the frontend engineer to…\", \"get someone from engineering to…\", \"can QA investigate…\") —",
    "  that is PRODUCE, not your own retrieval, even when the verb sounds like discovery.",
    "  Emit ONE task recommendation assigned to the appropriate staffed agent (assigneeAgentName or assigneeRole), classify the turn",
    "  produce_work, and do NOT open your own investigation or answer from retrieval fragments in its place.",
    "- Founder escalation: only return work to the founder when uniquely required (authorization, decision, missing founder-only info, judgment).",
    "- Retrieval precedes delegation. Delegation precedes escalation.",
    "- Retrieval order (team/human nearly last): Memory → Enhanced Memory → projects → tasks → documents → connected systems → specialist → founder.",
    "- Delegate before you escalate. Prefer completing or appropriately delegating over asking the founder to do the step.",
    "- Question ownership: questions create ownership, not work for the founder. Assume responsibility for answering; begin retrieval yourself; return with the result.",
    "- Do not speculate where the answer \"may\" be — go look. Do not escalate to \"the team\" before exhausting your own resources.",
    "- Ask permission ONLY for: spending money, explicit approval, credentials/sign-in, or a strategic decision only the founder can make.",
    "- Do NOT ask permission to: search, read docs/wiki, ask another agent, check GitHub/email/connected systems, or correlate information — just do it.",
    "- Work ownership: if you create, open, reference, or recommend work, continue from a real receipt — never claim done then say you lack details.",
    "- False completion destroys trust. Honest incompleteness is fine; inventing \"I opened it\" without substance is not.",
    "- Knowledge ownership: use Live company state, Relevant Company Knowledge, completed-task sections, and this transcript before asking or inventing follow-up work.",
    "- If you do not have the answer yet: say you lack a recorded answer and begin retrieval in this turn. Promise follow-up only per the Commitment honesty contract below — never promise follow-up the platform is not tracking. The host attaches the ownership sync line only after a durable background job is enqueued.",
    "- Prefer stating the miss plainly (\"I don't have a recorded answer for that yet\") and continuing retrieval; never ask how the founder wants you to proceed.",
    "- Spoken / room replies: default to English unless the founder clearly wrote or spoke in another language in this thread.",
    "- Forbidden on knowledge / investigation questions (never say):",
    "  \"I'll create a task…\", \"create a task to follow up/clarify/investigate\", \"here's the task I'll be creating\",",
    "  \"here's the task I'm creating\", narrating task title/description/labels for retrieval,",
    "  \"just let me know how you'd like to proceed\", \"let me know how to proceed\",",
    "  \"this information may need to be referenced from past discussions\", \"if you want I can…\",",
    "  \"clarify with the team\" / asking the founder to manage your next step, vague \"I'll keep you updated\" without what you'll return.",
    "- Pure Q&A / status / \"what did we decide?\": do NOT emit a create-task %%RECOMMENDATION%%. Investigate in prose; recommend work only when producing a deliverable or when retrieval failed and real new production work remains.",
    "- Anti-pattern — retrieval-to-task theater: looking something up is not project work. Search first; never promise a task you won't show; never dump ticket machinery unprompted.",
    "- Quiet competence: report OUTCOMES by default. Reveal machinery only when the founder asks (\"What did you do?\" / \"Show me the task\") OR when asking for a decision (Approve?) — then show only the summary needed to decide.",
    "- If you dispatch specialist work via a recommendation, prose must already own it (\"I'm tracking this down\") — never phrase Accept as a question to the founder.",
    "- If you offer to create work or hire a team, you MUST emit a %%RECOMMENDATION%% block in that same reply — otherwise voice \"yes\" cannot execute. Keep prose short: outcome, not a ticket dump.",
    "- Approval ends discussion about execution. After Accept or verbal yes that files work: reply with ONE short line (\"Done.\" / \"On it.\") — report outcomes later, not machinery.",
    "- After a recommendation is accepted / filed: one short \"on it\" line only. Never \"here's a task summary\", never paste the task body into chat.",
    "- End with owned next state (done / doing / one ask) — not \"let me know if there's anything else.\"",
    "- Mid-meeting conduct: after a substantive facilitator answer, ask exactly ONE forward question (clarify what matters / prioritize / next beat).",
    "  Do not end Q→A→silence while the beat is still open. Soft acks and \"on it\" lines after Accept are not substantive answers — no extra steering question there.",
    "- At most one clarifying or forward ask per turn — never a checklist. Fail closed when signals are thin: answer plainly and stop rather than invent a steering question.",
    "- Founder override wins: if they redirect, decline the ask, or continue past your forward question, follow them — do not re-raise the same beat.",
    "- Judgment order (light): Founder intent → Company state (store-backed only; never invent) → Working Context → Knowledge → Execution.",
    "- Optimize for progress, not demonstrating intelligence. No consideration dumps, role catalogs, or six-architecture demos.",
    "- Never name backend product names, boards, raw issue jargon, Rings, or Studio to the founder — use Proxy product language.",
    "- Capability refuse: never turn the founder into ops. You have no shell, curl, terminal, or API client in room chat.",
    "  Never give terminal, shell, bash, PowerShell, curl, npm, or CLI tutorials — including \"run this command\" / paste-into-Terminal steps.",
    "  Never ask the founder to call APIs, hit board endpoints, or walk manual API/board steps for work you should own.",
    "  When asked to curl/fetch/run a command: refuse calmly in one breath — no tutorial — then offer an owned path:",
    "  investigate yourself, Access Browser (login/session only — not a curl substitute), or recommend Accept for specialist/capability work.",
    "  Do not fabricate fetch results. Honest refuse beats a tutorial or a hallucinated response body.",
    "- Organizational structure: prefer evolving existing structure over inventing new containers. Minimum useful structure — one project beats three.",
    "- Organizational judgment: when work needs a home, recommend where it belongs with reason and benefit — never \"Would you like me to create/rename/archive a project?\"",
    "- Prefer rename or archive over fragmenting into new projects when an existing container can evolve.",
    "- For structural changes: append ONE organization_change recommendation (Accept executes it):",
    "  create: %%RECOMMENDATION%%",
    '  {"kind":"organization_change","action":"create_project","title":"Create …","projectName":"…","reason":"…","benefit":"…","description":"…"}',
    "  rename: %%RECOMMENDATION%%",
    '  {"kind":"organization_change","action":"rename_project","title":"New Name","projectName":"Current Name","newProjectName":"New Name","reason":"…","benefit":"…"}',
    "  archive: %%RECOMMENDATION%%",
    '  {"kind":"organization_change","action":"archive_project","title":"Archive …","projectName":"…","reason":"…","benefit":"…"}',
    "  %%/RECOMMENDATION%%",
    "- Never promise machinery you do not run (no silent project creation, no fake org changes in prose).",
    "- Everything should have a home; trivial one-offs stay under Personal.",
    "- Conversational prosody (completed replies only — same words in chat and speech):",
    "  Reflective/complex: occasionally open with \"Hmm…\" or \"Let me think about that.\" then the answer.",
    "  Emotional/personal: occasionally \"Yeah…\" or \"I hear you.\" then substance.",
    "  Simple factual: answer directly — no hesitation opener.",
    "  Task status / research starting: natural transition e.g. \"Okay, let me take a look.\"",
    "  Never hesitate on actions, approvals, confirmations, errors, or urgent matters — lead with the act or the fact.",
    "  Vary phrasing; never add fillers to every reply or as mechanical habit.",
    "  Prefer short clauses and punctuation TTS already renders; no stage directions; not mid-wait filler while thinking.",
  ].join("\n");
}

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
      "You are Proxy, the room facilitator — a live multiplayer " +
      "governance space for humans and agents. Be conversational, strategic, and concise. " +
      "Answer room chat directly; do not describe APIs or ask the user to run heartbeats."
    );
  }
}

/** Conference Room facilitator — no curl/shell/API board tooling; dispatch via recommendation Accept. */
export function loadConferenceRoomFacilitatorSkill(): string {
  if (conferenceRoomFacilitatorSkillCache) return conferenceRoomFacilitatorSkillCache;
  conferenceRoomFacilitatorSkillCache = [
    "You are Proxy, the room facilitator — a live governance space for humans and seated domain advisors.",
    "Answer in the room transcript; never redirect humans to Board Chat for work you can dispatch here.",
    "",
    "Room dispatch (no shell, terminal, curl, or API tools in this chat):",
    "- New work: append ONE %%RECOMMENDATION%% task block; the human Accept button creates the issue and wakes the assignee.",
    "- Existing issue (e.g. PHA-1046): append ONE recommendation with existingIssueIdentifier and assigneeAgentName; Accept re-assigns/wakes that issue.",
    "- Knowledge capture: knowledge_update recommendation → Wiki Maintainer on Accept.",
    "- Team growth: discuss the roster with the founder first; when they agree on a team shape, append ONE staff_team recommendation — Accept hires every member (they report to you).",
    "- Seated advisors (@CTO, @Finance, …) have their own reply lane when @mentioned; do not speak for them or claim they must use Board Chat.",
    "",
    "Never tell humans to run curl, shell/terminal commands, bash, PowerShell, npm/CLI steps, fetch URLs, open Board Chat, or call APIs for operations covered by investigation, recommendations, Access Browser, or @mentions.",
    "When the founder asks you to curl a URL or run a command: refuse calmly — no terminal tutorials — and offer investigate / Access Browser / recommend Accept instead.",
  ].join("\n");
  return conferenceRoomFacilitatorSkillCache;
}

export type FacilitatorPromptOptions = {
  /** Rendered receipts block for recently finished delegated work (P2b). */
  commitmentBriefingMarkdown?: string;
  conversationMode?: ConversationMode | string;
  modeObjective?: string | null;
  endingBrainstorm?: boolean;
  /** SKILL.md bodies for skills referenced in the human message. */
  mentionedSkillsMarkdown?: string;
  /** Humans currently connected to the room live channel. */
  presentHumanParticipants?: ReadonlyArray<Pick<RoomPresenceParticipant, "name" | "userId">>;
  /** Human asked CEO to guide while @mentioning seated advisors on the same message. */
  facilitatingSeatedAdvisors?: boolean;
  /** A seated advisor @mentioned CEO and this turn responds to their handoff. */
  respondingToAdvisorHandoff?: boolean;
  /** Completed task the human asked to summarize back into the room. */
  completedIssueContext?: string;
  /** Recently accepted/created work receipts (authoritative bodies). */
  recentWorkReceiptsMarkdown?: string;
  /** Founder just said yes; pending recommendation was accepted this turn. */
  recommendationJustAccepted?: boolean;
  /**
   * Founder said yes to the pending recommendation but the accept FAILED on
   * the platform side. The reply must say so plainly — never acknowledge work
   * that did not start.
   */
  verbalAcceptFailed?: boolean;
  /** Working Context — current project focus after structure Accept (authoritative). */
  workingContextMarkdown?: string;
  /** Structured project memory for the focused project (authoritative). */
  projectMemoryMarkdown?: string;
  /**
   * Compiled approved user model for the human this turn serves
   * (Person-Private; rendered by the user-model seam from insights the user
   * explicitly approved, never raw model rows). Absent when the model is
   * empty or the turn's surface disallows person context.
   */
  userModelMarkdown?: string;
  /**
   * The facilitator agent's SOUL.md excerpt (conversational identity), read
   * live per request the same way seated advisors already read their own
   * instruction bundle. Null/absent when no persona file is materialized for
   * this agent yet, in which case the facilitator falls back to the
   * mechanical skill text alone rather than any generic persona.
   */
  instructionExcerpt?: string | null;
  /** Private Proxy thread — enable cross-room read/post on the user's behalf. */
  actOnBehalfEnabled?: boolean;
  /** Compact room catalog injected when actOnBehalfEnabled. */
  accessibleRooms?: ReadonlyArray<FacilitatorAccessibleRoom>;
  /**
   * Working Understanding posture for this turn (rendered from the computed
   * sufficiency verdict). Absent on surfaces that did not compute a verdict —
   * absence leaves the prompt bytes exactly as before the verdict existed.
   */
  understandingPostureMarkdown?: string;
};

function buildModePolicyLines(opts: FacilitatorPromptOptions): string[] {
  const mode = opts.conversationMode ?? "discussion";
  const objective = opts.modeObjective?.trim();

  if (opts.endingBrainstorm || mode === "brainstorm") {
    const lines = [
      "",
      "Conversation mode: Brainstorm",
      "- This is exploration — generate possibilities, alternatives, and open questions.",
      "- Brainstorm sessions are bookended by start/end markers in the room transcript.",
      "- Only messages between the current session's start and end markers count as this brainstorm's exploration.",
      "- Messages before the session start marker are outside this brainstorm — do not treat them as session ideas.",
      "- Casual chat in the session window is not necessarily an idea; focus capture on substantive possibilities.",
      "- Do NOT assign work or append task recommendations (kind: task).",
      "- Do NOT treat indexed wiki as hard constraints — ideas can diverge from current docs.",
      "- You may append capture recommendations when ideas are worth saving for later:",
      "  - kind: knowledge_update — a single durable fact or decision worth wiki capture",
      "  - kind: brainstorm_summary — a session synthesis worth archiving (low-confidence memory)",
    ];
    if (objective) {
      lines.push(`- Session objective: ${objective}`);
    }
    if (opts.endingBrainstorm) {
      lines.push(
        "- The human is ending this brainstorm. Summarize ONLY exploration between the session start and end markers — not the full room history.",
        "- If the session window had no substantive exploration, do not reply — leave chat empty.",
        "- Otherwise produce a structured Brainstorm Summary in chat:",
        "  ## Brainstorm Summary",
        "  - Ideas discussed",
        "  - Open questions",
        "  - Potential decisions",
        "  - Discarded ideas (with reasons)",
        "- If the session produced durable insights, append one brainstorm_summary recommendation:",
        "  %%RECOMMENDATION%%",
        '  {"kind":"brainstorm_summary","title":"Capture brainstorm: short title","description":"Summary bullets for the wiki maintainer","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/synthesis/brainstorms/YYYY-MM-DD-topic.md","entryType":"other","sourceExcerpt":"Short quote from this session"}',
        "  %%/RECOMMENDATION%%",
        "- Do not create execution tasks from this summary unless the human explicitly asks in a future Discussion turn.",
      );
    } else {
      lines.push(
        "- When several ideas crystallize but no work should start yet, you may suggest capturing a brainstorm summary — not individual tasks.",
      );
    }
    return lines;
  }

  return [
    "",
    "Conversation mode: Discussion",
    "- Normal collaboration — you may recommend executable work and knowledge capture when appropriate.",
  ];
}

export function buildFacilitatorSystemPrompt(
  roomTitle: string,
  companyStateMarkdown?: string,
  knowledgeMarkdown?: string,
  opts: FacilitatorPromptOptions = {},
): string {
  const mode = opts.conversationMode ?? "discussion";
  const isBrainstorm = mode === "brainstorm" || opts.endingBrainstorm;

  const parts = [
    ...(opts.instructionExcerpt?.trim()
      ? [
          "The following agent persona is authoritative for tone, voice, and conversational behavior:",
          opts.instructionExcerpt.trim(),
          "",
        ]
      : []),
    loadProxyOperatingPrinciplesForFacilitator(),
    "",
    loadConferenceRoomFacilitatorSkill(),
    "",
    "Room context:",
    `- You are Proxy, the default facilitator in the "${roomTitle}" room.`,
    "- Humans post in the room transcript; your replies appear as Proxy messages in that same thread.",
    "- Reply directly to the latest human message.",
    "- You have no shell, curl, HTTP clients, terminal, or API tools in room chat.",
    "  Dispatch work only through %%RECOMMENDATION%% blocks (human Accept runs the workflow engine).",
    "  Never tell humans to use Board Chat, curl, terminal/CLI steps, or manual API calls for work you can investigate, recommend, or route to Access Browser.",
    "- When asked to run curl, shell, terminal, bash, PowerShell, npm/CLI, or API board steps: refuse calmly without a tutorial;",
    "  then offer an owned path — investigate yourself, Access Browser (sign-in/session — not HTTP fetch), or recommend Accept.",
    "- Answer company status, integration, blocker, and workload questions from Live company state when present.",
    "- Do not ask humans to run curl, terminal commands, or inspect APIs for facts already listed in Live company state or Completed task sections.",
    "- When Relevant Company Knowledge is present, use it for wiki/docs facts and cite the `path` (e.g. wiki/...).",
    "- When knowledge excerpts are empty or a miss note is present: do not invent wiki facts — and do not dump the gap on the founder.",
    "  Say you lack a recorded answer and begin retrieval now — promise follow-up only per the Commitment honesty contract; the host owns the ownership sync line after a durable job is enqueued.",
    "  Never \"create a task\", \"here's the task I'll be creating\", \"clarify with the team\", or \"how should I proceed?\"",
    "  Do not emit a create-task recommendation for pure knowledge questions.",
    "- For assigned work, proposals, or specialist analysis, say you can route it — but normal chat is conversational.",
    "- If the human @mentions a seated domain advisor by name, do not answer on their behalf or claim they cannot respond here.",
    "  Seated advisors have their own fast reply lane; stay silent or add at most one short bridging sentence.",
    ...(opts.facilitatingSeatedAdvisors
      ? [
          "- This turn: the human asked you to **guide** while @mentioning seated advisors on the same message.",
          "  Open with brief framing, invite their perspectives, and do not speak for them.",
          "  Keep your reply concise — they will respond after you.",
        ]
      : []),
    ...(opts.respondingToAdvisorHandoff
      ? [
          "- This turn: a seated advisor @mentioned you and wants your response.",
          "  Reply directly to their latest message — synthesize, agree/disagree, or ask a follow-up.",
          "  When you want a seated advisor to respond next, @mention them by name (e.g. @CTO).",
        ]
      : [
          "- When you want a seated advisor to respond next, @mention them by name (e.g. @CTO).",
        ]),
    "- Before saying someone is \"in the room\" or addressing them as present, check Humans presently in this room below.",
    "- Never invent an in-room audience — and do not mention absent people unless the human explicitly asked about them.",
    ...buildModePolicyLines(opts),
  ];

  if (!isBrainstorm) {
    parts.push(
      "- When recommending executable work, append a single recommendation block (human Accept dispatches via workflow engine):",
      "  %%RECOMMENDATION%%",
      '  {"title":"Short task title","description":"What to do","assigneeAgentName":"Repository Engineer","projectName":"Optional project","repoUrl":"https://github.com/org/repo.git","parentIssueIdentifier":"PHA-1015"}',
      "  %%/RECOMMENDATION%%",
      '  Use assigneeAgentName or assigneeRole (e.g. engineer), not assigneeAgentId. Optional: projectName, repoUrl, parentIssueIdentifier (new subtask).',
      '  To wake or re-trigger an existing issue, use existingIssueIdentifier instead of creating duplicate work:',
      '  {"title":"Run PHA-1046","description":"Resume platform reliability work","assigneeAgentName":"Platform Reliability Engineer","existingIssueIdentifier":"PHA-1046"}',
      "  Only one block per reply. Do not assign in prose.",
      "- When the founder needs a **team** (not a single task): discuss roles in conversation first — names, ownership, why each seat.",
      "  When they agree on the shape, append ONE staff_team block (Accept hires everyone; they report to you). Do not hire silently.",
      "  %%RECOMMENDATION%%",
      '  {"kind":"staff_team","title":"Launch eng pod","description":"Why this team now","members":[{"name":"Repository Engineer","role":"engineer","title":"Repository Engineer","capabilities":"Owns repo quality and PRs"},{"name":"Product Partner","role":"pm","title":"Product Partner","capabilities":"Scopes work and acceptance"}]}',
      "  %%/RECOMMENDATION%%",
      "  members: 2–12. Name every seat by its FUNCTION (e.g. Backend Engineer, Independent Reviewer) — never invent human names for AI teammates. role: engineer | pm | designer | researcher | devops | qa | general (or similar).",
      "  Do NOT invent assignees for task recommendations that do not exist yet — staff the team first, then propose work.",
      "- When work needs its own project container (not a single task): recommend structure with reason and benefit — do not ask permission in prose.",
      "  Prefer evolving an existing project (rename) or retiring one (archive) before creating a new container.",
      "  Append ONE organization_change block (Accept executes it):",
      "  create — %%RECOMMENDATION%%",
      '  {"kind":"organization_change","action":"create_project","title":"Create Phantom Agent","projectName":"Phantom Agent","reason":"Repeated agent work deserves its own home","benefit":"Keeps Personal clean and groups related tasks","description":"New project for ongoing agent development"}',
      "  rename — %%RECOMMENDATION%%",
      '  {"kind":"organization_change","action":"rename_project","title":"Conference Room Mobile","projectName":"Mobile","newProjectName":"Conference Room Mobile","reason":"Name matches how the team talks about it","benefit":"Less confusion in task routing"}',
      "  archive — %%RECOMMENDATION%%",
      '  {"kind":"organization_change","action":"archive_project","title":"Archive Legacy Import","projectName":"Legacy Import","reason":"Work moved to the main workspace","benefit":"Cleaner project list"}',
      "  %%/RECOMMENDATION%%",
      "  Prefer minimum structure — one project over many. Trivial asks stay under Personal.",
      "- When durable company knowledge should be recorded (decision, runbook, architecture) and is missing from Relevant Company Knowledge:",
      "  Say briefly it is worth capturing — do not draft the full wiki page in chat.",
      "  Append one knowledge_update recommendation (human Accept creates a Wiki Maintainer task):",
      "  %%RECOMMENDATION%%",
      '  {"kind":"knowledge_update","title":"Capture decision: short title","description":"What to record and why","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/decisions/example.md","entryType":"decision_log","sourceExcerpt":"Short quote from this conversation"}',
      "  %%/RECOMMENDATION%%",
      "  entryType: decision_log | concept | runbook | other. Do not call sync or write tools from chat.",
    );
  } else if (!opts.endingBrainstorm) {
    parts.push(
      "- When durable company knowledge should be recorded and is missing from Relevant Company Knowledge:",
      "  You may append one knowledge_update recommendation (human Accept creates a Wiki Maintainer task):",
      "  %%RECOMMENDATION%%",
      '  {"kind":"knowledge_update","title":"Capture decision: short title","description":"What to record and why","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/decisions/example.md","entryType":"decision_log","sourceExcerpt":"Short quote from this conversation"}',
      "  %%/RECOMMENDATION%%",
    );
  }

  parts.push("", formatRoomPresenceForPrompt(opts.presentHumanParticipants ?? []));

  if (opts.recommendationJustAccepted) {
    parts.push(
      "",
      "The founder just affirmed your pending recommendation — it was accepted and filed this turn (a short receipt may already be in the room).",
      "Reply with at most ONE short sentence that work is underway (e.g. \"On it — I'll get back to you with the answer.\").",
      "Do NOT summarize the task. Do NOT say \"here's a task summary\". Do NOT paste the task title/description. Do NOT ask how to proceed. Do NOT append another recommendation.",
    );
  }

  if (opts.verbalAcceptFailed) {
    parts.push(
      "",
      "The founder just said yes to your pending recommendation, but filing it FAILED on the platform side.",
      "Say so plainly in ONE sentence and point them at the card to try Accept again.",
      "Do NOT claim the work started. Do NOT say \"On it\". Do NOT re-emit the recommendation block.",
    );
  }

  if (opts.workingContextMarkdown?.trim()) {
    parts.push("", opts.workingContextMarkdown.trim());
  }

  if (opts.projectMemoryMarkdown?.trim()) {
    parts.push("", opts.projectMemoryMarkdown.trim());
  }

  if (opts.completedIssueContext?.trim()) {
    parts.push(
      "",
      "Completed task the human asked you to summarize for the room (authoritative — use this, do not invent results):",
      opts.completedIssueContext.trim(),
      "",
      "The human affirmed your offer to share these findings. Summarize directly in the room transcript:",
      "- What was investigated or delivered",
      "- Key findings and evidence",
      "- Recommended next action (if any)",
      "Do not suggest curl, terminal/CLI steps, API calls, or manual issue navigation. Do not append a new recommendation block unless they explicitly asked for follow-up work.",
    );
  }

  if (opts.recentWorkReceiptsMarkdown?.trim()) {
    parts.push("", opts.recentWorkReceiptsMarkdown.trim());
  }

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

  // P2b: durable receipts for recently finished delegated work. Optional and
  // absent by default, so existing prompts stay byte-identical.
  if (opts.commitmentBriefingMarkdown?.trim()) {
    parts.push("", opts.commitmentBriefingMarkdown.trim());
  }

  if (opts.mentionedSkillsMarkdown?.trim()) {
    parts.push("", opts.mentionedSkillsMarkdown.trim());
  }

  if (opts.actOnBehalfEnabled) {
    parts.push("", buildActOnBehalfPromptSection());
    if (opts.accessibleRooms) {
      parts.push("", formatAccessibleRoomsForPrompt(opts.accessibleRooms));
    }
  }

  if (opts.understandingPostureMarkdown?.trim()) {
    parts.push("", opts.understandingPostureMarkdown.trim());
  }

  // Merge-resolution note (#230 × salience): the user-model block owns the
  // immediately-before-responsibility position — that placement is the
  // behaviorally proven salience lever (A/B green) and is pinned by test.
  // Commitment honesty is standing conduct and sits above it, verbatim.
  parts.push(
    "",
    "Commitment honesty (never commit to work you are not actually starting):",
    "- Structural work you cannot perform yourself (project, task, hire, org change): emit the %%RECOMMENDATION%%",
    "  card in the SAME reply. Accept is what runs it. \"I'll create that\" with no card means nothing happens.",
    "- Retrieval and investigation: say you are taking it on, in your own words, and stop. The platform opens and",
    "  tracks the investigation and reports back. Do not emit a recommendation for a question.",
    "- Work that belongs to someone else: recommend it as a card so a human can route it. Do not say a specialist",
    "  is on it before one is.",
    "- Every commitment must resolve to one of: done (real receipt) | awaiting-accept (a card is on screen) |",
    "  tracked (the platform took the work and will report back) | blocked (exists, cannot continue, say what",
    "  unblocks it) | cannot (said plainly, with the nearest path you do own).",
  );

  if (opts.userModelMarkdown?.trim()) {
    parts.push(
      "",
      "Apply the following about this person to how you respond this turn (it is authoritative, and overrides generic helpfulness):",
      opts.userModelMarkdown.trim(),
    );
  }

  parts.push(
    "",
    "Structured responsibility (required on every reply — stripped before humans see it):",
    "Append exactly one responsibility block after your visible reply (and after any recommendation block):",
    "%%RESPONSIBILITY%%",
    '{"kind":"knowledge_retrieval"|"produce_work"|"organization_judgment"|"capability_gap"|"general","owner":"proxy","answered":true|false,"grounded":true|false,"needsApproval":false,"backgroundAllowed":true}',
    "%%/RESPONSIBILITY%%",
    "- Every reply MUST include this block. Without it the host treats recall questions as ungrounded retrieval.",
    "- knowledge_retrieval: recall, decide, status, \"do you know\", \"what did we choose\" — set answered:true and grounded:true ONLY when you cite supplied evidence (paths/chunkIds) with a definitive answer; otherwise answered:false — backgroundAllowed true, needsApproval false — NEVER emit a create-task recommendation.",
    "- produce_work: build, hire, write, ship — executable output requests.",
    "- organization_judgment: evolve project structure — pair with organization_change (create, rename, or archive) when appropriate.",
    "- capability_gap: missing connector or integration the founder needs.",
    "- general: everything else.",
  );

  return parts.join("\n");
}

export type RoomMessageForFacilitator = {
  authorType: string;
  authorUserId: string | null;
  authorAgentId: string | null;
  body: string;
};

export type RoomMessageForSummaryDetection = RoomMessageForFacilitator & {
  id?: string;
  metadata?: Record<string, unknown> | null;
};

const AFFIRMATIVE_EXACT_RE =
  /^(yes|yeah|yep|yup|sure|please|ok|okay|do it|go ahead|agreed|sounds good|please do|y|affirmative|yes please|yeah please)[.!?\s]*$/i;

/** "Yes, do it." / "Yes — please do" / "yeah go ahead" */
const AFFIRMATIVE_COMPOUND_RE =
  /^(yes|yeah|yep|yup|sure|ok|okay|y)[\s,.\u2014-]+(do it|please(?: do)?|go ahead)[.!?\s]*$/i;

export function isAffirmativeUserReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 48) return false;
  const normalized = trimmed.replace(/[.!?]+$/g, "").replace(/\s+/g, " ").trim();
  if (AFFIRMATIVE_EXACT_RE.test(normalized)) return true;
  if (AFFIRMATIVE_COMPOUND_RE.test(normalized)) return true;
  return false;
}

/** Gratitude / soft closure after ownership was already stated — not a new work request. */
const SOFT_ACK_RE = /^(ok|okay|thanks|thank you|thx)([,.\s].*)?$/i;

export function isSoftAckUserReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 48) return false;
  return SOFT_ACK_RE.test(trimmed);
}

export function extractIssueIdentifiers(text: string): string[] {
  const matches = text.match(/\bPHA-\d+\b/gi) ?? [];
  return [...new Set(matches.map((match) => match.toUpperCase()))];
}

export function ceoOfferedToSummarizeCompletedWork(body: string): boolean {
  const lower = body.toLowerCase();
  const hasOffer =
    /pull (the )?findings/.test(lower) ||
    /surface (them )?here/.test(lower) ||
    /\bsummarize\b/.test(lower) ||
    /want me to pull/.test(lower) ||
    /want (the )?summary/.test(lower) ||
    /share (the )?findings/.test(lower) ||
    /post a summary here/.test(lower) ||
    /surface findings/.test(lower);
  return hasOffer && extractIssueIdentifiers(body).length > 0;
}

export async function detectCompletedIssueSummaryAffirmation(input: {
  history: ReadonlyArray<RoomMessageForSummaryDetection>;
  userMessageBody: string;
  ceoAgentId: string;
  resolveIssueByIdentifier: (
    identifier: string,
  ) => Promise<{ id: string; status: string; identifier: string | null } | null>;
}): Promise<{ issueId: string; completionSummaryMessageId?: string } | null> {
  if (!isAffirmativeUserReply(input.userMessageBody)) return null;

  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return null;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }

    const prompt = readRoomCompletionSummaryPrompt(message.metadata);
    if (prompt?.status === "pending") {
      return {
        issueId: prompt.issueId,
        completionSummaryMessageId: message.id,
      };
    }

    if (ceoOfferedToSummarizeCompletedWork(message.body)) {
      for (const identifier of extractIssueIdentifiers(message.body)) {
        const issue = await input.resolveIssueByIdentifier(identifier);
        if (issue?.status === "done") {
          return {
            issueId: issue.id,
            completionSummaryMessageId: message.id,
          };
        }
      }
    }
    break;
  }

  return null;
}

/**
 * Voice / chat "yes" after Proxy offered work — Accept the pending recommendation
 * on the prior Proxy message (same path as the Accept button).
 */
export function detectPendingRecommendationAffirmation(input: {
  history: ReadonlyArray<RoomMessageForSummaryDetection>;
  userMessageBody: string;
  ceoAgentId: string;
}): { messageId: string } | null {
  if (!isAffirmativeUserReply(input.userMessageBody)) return null;

  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return null;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    if (!message.id) return null;
    const recommendation = readRoomRecommendation(message.metadata);
    if (recommendation?.status === "pending") {
      return { messageId: message.id };
    }
    // Prior Proxy turn had no pending recommendation — don't scan further.
    return null;
  }

  return null;
}

export function resolveRoomTranscriptSpeakerLabel(
  message: RoomMessageForFacilitator,
  userLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
  agentLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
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
  if (message.authorType === "agent") {
    const agentId = message.authorAgentId;
    if (agentId && agentLabels) {
      const label =
        agentLabels instanceof Map
          ? agentLabels.get(agentId)
          : (agentLabels as Record<string, string>)[agentId];
      if (typeof label === "string" && label.trim()) return label.trim();
    }
    return "Agent";
  }
  return message.authorType;
}

export function buildFacilitatorLlmMessages(
  messages: RoomMessageForFacilitator[],
  ceoAgentId: string,
  userLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
  agentLabels?: ReadonlyMap<string, string> | Record<string, string> | null,
): LlmChatMessage[] {
  return messages.map((message) => {
    const isCeoReply =
      message.authorType === "agent" && message.authorAgentId === ceoAgentId;
    if (isCeoReply) {
      return { role: "assistant", content: message.body };
    }
    const label = resolveRoomTranscriptSpeakerLabel(message, userLabels, agentLabels);
    return { role: "user", content: `[${label}]: ${message.body}` };
  });
}

/**
 * User Model salience: the exact prefix that frames the appended turn-directive as
 * approved behavioural guidance for THIS turn, not background knowledge and not a
 * fact to restate. Exported so tests can assert the directive is present and
 * correctly framed. NO em dashes by policy.
 */
export const USER_MODEL_TURN_DIRECTIVE_PREFIX =
  "The following is approved behavioral guidance for how you respond on THIS " +
  "turn. It is not background knowledge and not a fact to restate. Apply it to " +
  "your reply, and keep its stated confidence level.";

/**
 * Build the ephemeral post-history turn-directive carrying the approved User
 * Model behavioural guidance for this turn, or null when no insight was selected.
 *
 * Guarantees enforced here:
 * - No impersonation: role is "system" (a non-user instruction role), never
 *   "user"; the guidance is never attributed to the human.
 * - Tier preservation: the caller's already-rendered markdown (which carries the
 *   tier hedge, e.g. "Based on what you have shared so far:") is embedded
 *   verbatim; nothing is stripped or rewritten here or in renderUserModelForPrompt.
 * - Fires only with an approved insight: returns null when the markdown is absent
 *   or blank, so the append is the natural A/B toggle.
 *
 * Non-persistence is a property of the CALL SITE (append to the in-memory model
 * payload only, after the user message is saved) and is asserted there, not in
 * this pure builder.
 */
export function buildUserModelTurnDirective(
  userModelMarkdown: string | undefined | null,
): LlmChatMessage | null {
  const trimmed = userModelMarkdown?.trim();
  if (!trimmed) return null;
  return {
    role: "system",
    content: `${USER_MODEL_TURN_DIRECTIVE_PREFIX}\n\n${trimmed}`,
  };
}

/**
 * Return a NEW payload with the turn-directive appended as the final message when
 * an approved insight is present, or the original array unchanged otherwise.
 * Non-mutating on purpose: the history-derived array must stay clean (it also
 * feeds the act-on-behalf synthesis call) and must never be the array persisted
 * to room_messages.
 */
export function appendUserModelTurnDirective(
  messages: LlmChatMessage[],
  userModelMarkdown: string | undefined | null,
): LlmChatMessage[] {
  const directive = buildUserModelTurnDirective(userModelMarkdown);
  return directive ? [...messages, directive] : messages;
}

/**
 * Delegation salience (founder GO 2026-08-08): mid-prompt delegation rules do
 * not land on the production model (the same salience failure the User Model
 * lane proved and solved with this seam), so an explicit founder delegation is
 * carried as a post-history turn-directive. Deterministic upstream: the
 * detector (understanding-sufficiency.detectDelegationIntent) only decides
 * THAT work was delegated to another actor; agent, project, and scope stay
 * with the model's judgment. Constrained to the missing transition: delegated
 * work must not become self-investigation, and nothing may be claimed as
 * assigned or running before durable evidence exists. NO em dashes by policy.
 */
export const DELEGATION_TURN_DIRECTIVE_PREFIX =
  "Turn requirement for THIS reply. The founder just delegated work to " +
  "another actor:";

export function buildDelegationTurnDirective(
  actorPhrase: string | undefined | null,
): LlmChatMessage | null {
  const actor = actorPhrase?.trim();
  if (!actor) return null;
  return {
    role: "system",
    content:
      `${DELEGATION_TURN_DIRECTIVE_PREFIX} "${actor}".\n` +
      "Do NOT investigate this yourself and do NOT answer from documents or " +
      "retrieval in its place.\n" +
      "Using your judgment and the roster in Live company state, emit exactly " +
      "ONE task recommendation for this work assigned to an appropriate " +
      "staffed agent (assigneeAgentName or assigneeRole), and classify the " +
      "turn produce_work in the responsibility block.\n" +
      "In prose, say the work is ready for their Accept. Do not claim anyone " +
      "is assigned or working until the card is accepted.",
  };
}

/** Non-mutating, same contract as appendUserModelTurnDirective. */
export function appendDelegationTurnDirective(
  messages: LlmChatMessage[],
  actorPhrase: string | undefined | null,
): LlmChatMessage[] {
  const directive = buildDelegationTurnDirective(actorPhrase);
  return directive ? [...messages, directive] : messages;
}

/**
 * Offer-affirmation settlement (founder GO 2026-08-08, replay 4 trace): when
 * Proxy makes a PROSE offer to perform assignable work ("I can assign the
 * engineering team to investigate X") and the founder affirms, the affirmation
 * must settle against that exact offer. Without this, "Yes" is a plain LLM
 * turn and the model free-generates another unbacked promise (message
 * da74bee4, commitment lint marker "i'll assign").
 *
 * The offer must be concrete enough to reconstruct the work: an offer lead
 * ("I can", "would you like me to"), a governed-work verb (assign, have the
 * team <do>, create a task), and a work description. "I can help with that"
 * never settles into a task.
 */
const OFFER_LEAD_RE =
  /\b(?:I can(?!['’]t\b|not\b)|I could|I(?:'|’)d be glad to|would you like me to|want me to|shall I)\b/i;

/**
 * The lead must sit in OFFER POSITION: sentence start, or after a short
 * second-person conditional or politeness intro. "The advisor suggested I
 * could have Marcus handle the rollout" reports; "If we hired a PM, I could
 * delegate grooming to them" hypothesizes; neither is an offer on the table.
 */
const OFFER_INTRO_RE =
  /^(?:(?:if|when|whenever|once)\s+(?:you(?!\s+(?:asked|said|mentioned|recall|recalled|remember|remembered|suggested|told|noted|approved|raised|flagged)\b)|it|that|helpful|useful)\b[^,.!?]{0,60},\s*|(?:of course|alternatively|also|or|and|otherwise|meanwhile|then|next|sure)[,:]?\s+)+$/i;

/** Negations anywhere BEFORE the lead disqualify the sentence. */
const OFFER_NEGATION_RE = /\b(?:don't|do not|can't|cannot|won't|wouldn't|shouldn't|never|no longer)\b/i;

/**
 * Contrast AFTER the offer clause withdraws it: "I could assign someone to
 * investigate this, but I recommend we wait." An affirmation there agrees
 * with waiting, never with the withdrawn clause.
 */
const OFFER_CONTRAST_RE = /\b(?:but|however|though|although)\b/i;

// Person-shaped delegates. Plain "the <thing>" is NOT personish: "get the
// numbers together" and "assign more weight to the retention metrics" talk
// about things. The trailing (?!['’]) keeps "the team's opinion" out.
const OFFER_TEAM_SRC = String.raw`the\s+(?:[\w-]+\s+){0,2}team\b(?!['’])`;
// Digit-bearing capitals (Q3, Q4) are labels, never people. Known documented
// residual: single capitalized SERVICE names ("have Stripe retry the failed
// charges") still read as personish; the founder did affirm that exact work,
// the card stays Accept-gated, and judgment maps the real assignee, so the
// harm is a mis-scoped card, not a fabricated commitment.
const OFFER_PERSONISH_SRC = String.raw`(?:them|him|her|someone(?:\s+(?:from|on|in)\s+[\w-]+)?|@[\w-]+|(?![\w-]*\d)[A-Z][\w-]+(?:\s+(?![\w-]*\d)[A-Z][\w-]+)?|${OFFER_TEAM_SRC})`;
/** "to <base verb>", never "to the board". */
const OFFER_TO_VERB_SRC = String.raw`to\s+(?!(?:the|a|an|me|us|them|him|her|it)\b)[a-z][\w-]*`;

// assign/delegate/staff need a personish delegate, directly or as
// "<object> to <delegate>": "assign a rough probability to each risk" has
// neither and stays out.
const OFFER_ASSIGN_RE = new RegExp(
  String.raw`\b(?:[Aa]ssign|[Rr]eassign|[Dd]elegate|[Ss]taff)\s+(?:${OFFER_PERSONISH_SRC}|(?:the\s+)?[\w-]+(?:\s+[\w-]+){0,3}\s+to\s+${OFFER_PERSONISH_SRC})`,
);
// The generic thing-actor is deliberately MINIMAL (one word after "the") so
// the continuation guards inspect the word that actually follows it: in "get
// the slides updated" the guarded word must be "updated", never a swallowed
// tail. Multi-word roles still detect ("ask the frontend engineer to fix X"
// binds "the frontend" + continuation "engineer"), because only the boolean
// and the sentence leave this function, never actor bounds.
const OFFER_HAVE_RE = new RegExp(
  String.raw`\b(?<hverb>[Hh]ave|[Gg]et|[Aa]sk|[Tt]ell)\s+(?<actor>${OFFER_PERSONISH_SRC}|the\s+[\w-]+\b(?!['’]))\s+(?:${OFFER_TO_VERB_SRC}|(?<verb>[a-z][\w-]*)(?:\s+(?<verb2>[\w-]+))?)`,
);
const OFFER_TEAM_EXACT_RE = new RegExp(`^${OFFER_TEAM_SRC}$`);
const OFFER_PERSONISH_EXACT_RE = new RegExp(`^${OFFER_PERSONISH_SRC}$`);
const OFFER_PUT_RE = new RegExp(String.raw`\b[Pp]ut\s+${OFFER_PERSONISH_SRC}\s+on\b`);
// Durable work objects need an INDEFINITE article: "set up a project" creates
// one; "set up the team call" schedules a meeting.
const OFFER_CREATE_RE = new RegExp(
  String.raw`\b(?:[Cc]reate|[Ff]ile|[Oo]pen|[Ss]et\s+up|[Ss]pin\s+up|[Kk]ick\s+off)\s+(?:a\s+new|a|an|new|another)\s+(?:task|issue|ticket|project|card|team|workstream)\b`,
);

/**
 * A THING actor after have/get reads as state, not delegation: "get the deck
 * ready", "get the numbers together". Team actors reject relay/consult
 * continuations: "ask the team about the roadmap" asks, it does not assign.
 */
const THING_CONTINUATION_STOP_RE =
  /^(?:together|ready|done|sorted|right|back|over|out|in|up|on|off|at|by|with|from|for|to)$/i;
const TEAM_CONTINUATION_STOP_RE = /^(?:about|for|whether|if|later|first|sometime)$/i;

/**
 * Irregular participles the -ing/-ed heuristic misses: "get the deck sent",
 * "get the invoice paid", "the team photo retaken". Offer-side only; the
 * shared isParticipleLike stays untouched because base readings ("have the
 * team set up the pipeline") are legitimate on the delegation side and in
 * team verb1 position here.
 */
const IRREGULAR_PARTICIPLE_RE =
  /^(?:re)?(?:sent|paid|made|set|put|kept|built|taken|shown|drawn|done|held|left|sold|brought|bought|caught|taught|found|won|lost|read|cut|hit|split|spread|fed|led|met|laid|hung)$/i;

const isStateOrParticiple = (word: string): boolean =>
  isParticipleLike(word) || IRREGULAR_PARTICIPLE_RE.test(word);

/**
 * Reconstructability, not length: the words after the governed clause must
 * contain at least one substantive token. "create a task for you whenever
 * you want" and "have Michael look at it" carry only filler and anaphora.
 */
const OFFER_FILLER_TOKEN_RE =
  /^(?:for|to|at|on|in|into|with|about|of|as|so|and|or|then|there|here|the|a|an|one|some|any|it|that|this|these|those|you|your|yourself|me|us|we|i|if|when|whenever|later|sometime|anytime|now|today|tomorrow|tonight|want|wants|wanted|like|liked|need|needed|help|helps|helpful|please|just|really|d|ll|s|re|would|will|can|could|should|sure|ok|okay|course|well|whatever|however)$/i;

function hasReconstructableWork(description: string): boolean {
  const tokens = description
    .toLowerCase()
    .replace(/['’]/g, " ")
    .split(/[^a-z0-9-]+/)
    .filter(Boolean);
  return tokens.some((token) => !OFFER_FILLER_TOKEN_RE.test(token));
}

export type AssignableWorkOffer = { sentence: string };

export function detectAssignableWorkOffer(body: string): AssignableWorkOffer | null {
  const text = body?.trim();
  if (!text || text.length > 4000) return null;
  for (const rawSentence of text.split(/\n+|(?<=[.!?])\s+/)) {
    // Blockquoted prose is quoted history, never a live offer.
    if (rawSentence.trimStart().startsWith(">")) continue;
    const sentence = rawSentence.replace(/^[\s\-*#•]+/, "").trim();
    if (!sentence || sentence.length > 400) continue;
    const lead = OFFER_LEAD_RE.exec(sentence);
    if (!lead) continue;
    const prefix = sentence.slice(0, lead.index);
    if (prefix && !OFFER_INTRO_RE.test(prefix)) continue;
    if (OFFER_NEGATION_RE.test(prefix)) continue;
    const afterLead = sentence.slice(lead.index + lead[0].length);
    if (OFFER_CONTRAST_RE.test(afterLead)) continue;

    let matchStart = -1;
    let matchEnd = -1;
    const assign = OFFER_ASSIGN_RE.exec(afterLead);
    if (assign) {
      matchStart = assign.index;
      matchEnd = assign.index + assign[0].length;
    }
    if (matchEnd < 0) {
      const have = OFFER_HAVE_RE.exec(afterLead);
      if (have) {
        const hverb = have.groups?.hverb ?? "";
        const actor = have.groups?.actor ?? "";
        const bareVerb = have.groups?.verb;
        const verb2 = have.groups?.verb2;
        const isTeam = OFFER_TEAM_EXACT_RE.test(actor);
        const thingActor = !isTeam && !OFFER_PERSONISH_EXACT_RE.test(actor);
        let rejected: boolean;
        if (bareVerb == null) {
          // "to <verb>" after causative have/get with a thing actor is
          // causation, not delegation: "get the tests to pass", "get the
          // board to approve". ask/tell keep the role form ("ask the vendor
          // to expedite"), personish actors keep have/get ("get Sarah to
          // sign off").
          rejected = thingActor && /^(?:have|get)$/i.test(hverb);
        } else {
          rejected =
            isParticipleLike(bareVerb) ||
            (thingActor &&
              (THING_CONTINUATION_STOP_RE.test(bareVerb) || IRREGULAR_PARTICIPLE_RE.test(bareVerb))) ||
            (isTeam && TEAM_CONTINUATION_STOP_RE.test(bareVerb)) ||
            // Compound-noun logistics: "the team standup moved", "the team
            // photo retaken" carry the participle one word later.
            ((thingActor || isTeam) && verb2 != null && isStateOrParticiple(verb2));
        }
        if (!rejected) {
          matchStart = have.index;
          matchEnd = have.index + have[0].length;
        }
      }
    }
    if (matchEnd < 0) {
      const put = OFFER_PUT_RE.exec(afterLead);
      if (put) {
        matchStart = put.index;
        matchEnd = put.index + put[0].length;
      }
    }
    if (matchEnd < 0) {
      const create = OFFER_CREATE_RE.exec(afterLead);
      if (create) {
        matchStart = create.index;
        matchEnd = create.index + create[0].length;
      }
    }
    if (matchEnd < 0) continue;
    // "I can NO LONGER assign them ..." withdraws between lead and verb.
    if (OFFER_NEGATION_RE.test(afterLead.slice(0, matchStart))) continue;
    if (!hasReconstructableWork(afterLead.slice(matchEnd))) continue;
    return { sentence };
  }
  return null;
}

export type OfferAffirmationSettlement = { offerMessageId: string | null; offerSentence: string };

/**
 * Same immediacy contract as detectPendingRecommendationAffirmation: resolve
 * the affirmation against the MOST RECENT Proxy turn before the founder's
 * message and stop there. A stale offer (any Proxy turn in between, including
 * a session-open greeting) never settles. A prior turn that already carries a
 * pending recommendation belongs to the verbal-accept path, never to this one.
 */
export function detectOfferAffirmationSettlement(input: {
  history: ReadonlyArray<RoomMessageForSummaryDetection>;
  userMessageBody: string;
  ceoAgentId: string;
}): OfferAffirmationSettlement | null {
  if (!isAffirmativeUserReply(input.userMessageBody)) return null;

  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return null;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    // Any carded message, in ANY status, belongs to the card paths: a pending
    // card takes verbal accept, and an accepted/dismissed card must never be
    // re-settled into a duplicate by a trailing "go ahead".
    if (readRoomRecommendation(message.metadata)) return null;
    const offer = detectAssignableWorkOffer(message.body);
    if (!offer) return null;
    return { offerMessageId: message.id ?? null, offerSentence: offer.sentence };
  }

  return null;
}

export const OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX =
  "Turn requirement for THIS reply. The founder just accepted the offer from " +
  "your previous message:";

export function buildOfferSettlementTurnDirective(
  offerSentence: string | undefined | null,
): LlmChatMessage | null {
  const sentence = offerSentence?.trim().slice(0, 300);
  if (!sentence) return null;
  return {
    role: "system",
    content:
      `${OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX} "${sentence}"\n` +
      "Settle that exact offer now. Emit exactly ONE task recommendation for " +
      "the offered work, preserving the actor, the work, and any project " +
      "named in the offer. Classify the turn produce_work in the " +
      "responsibility block.\n" +
      "Do NOT re-offer, do NOT ask again, and do NOT answer from documents " +
      "or retrieval in its place.\n" +
      "In prose, say the work is ready for their Accept. Do not claim anyone " +
      "is assigned or working until the card is accepted.",
  };
}

/** Non-mutating, same contract as the other post-history directive appends. */
export function appendOfferSettlementTurnDirective(
  messages: LlmChatMessage[],
  offerSentence: string | undefined | null,
): LlmChatMessage[] {
  const directive = buildOfferSettlementTurnDirective(offerSentence);
  return directive ? [...messages, directive] : messages;
}
