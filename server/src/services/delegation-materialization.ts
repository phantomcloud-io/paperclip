/**
 * Governed delegation materialization (founder GO 2026-08-09; judgment split
 * and transport injection per the replay-8 directive).
 *
 * Invariant (with the route's owned-work bypass): delegation recognized ->
 * Proxy self-execution prohibited -> the governed delegation object either
 * materializes or explicitly fails with the unresolved requirement. No third
 * state.
 *
 * Architecture, per founder direction: the model's job is JUDGMENT ONLY --
 * which staffed worker (or functional role) should own the work, and whether
 * the request clearly belongs to a known project. Once a valid judgment
 * exists, the Task recommendation is constructed by ordinary deterministic
 * code from the founder's own sentence. Card existence never depends on a
 * conversational model emitting anything beyond a tiny judgment object.
 *
 * Transport is INJECTED: replay 8 failed twice in production with a 401
 * because this service called the provider directly while the platform
 * routes model traffic through its own transport. The route passes a `chat`
 * closure that uses exactly the same routing as the primary facilitator
 * call; this module never touches provider credentials.
 *
 * Nothing here is hard-coded to any team, sentence, or vendor.
 */
import type { RoomRecommendationPayload } from "@paperclipai/shared";
import type { LlmChatMessage } from "./board-chat-llm-stream.js";
import { logger } from "../middleware/logger.js";

/** Same transport as the primary facilitator call, injected by the route. */
export type DelegationJudgmentChat = (
  systemPrompt: string,
  messages: LlmChatMessage[],
) => Promise<string>;

export type DelegationRosterMember = {
  name: string;
  role: string;
  status: string;
};

export type DelegationMaterializationInput = {
  /** The founder's own words for the delegate ("the engineering team"). */
  actorPhrase: string;
  /** The founder's complete request, verbatim. */
  userMessageBody: string;
  /** Live staffed roster; the assignee must come from here (or be a role). */
  roster: ReadonlyArray<DelegationRosterMember>;
  /** Known project names; projectName may only be one of these. */
  projectNames?: ReadonlyArray<string>;
};

export type DelegationMaterializationResult =
  | { outcome: "materialized"; recommendation: RoomRecommendationPayload; prose: string }
  | { outcome: "missing_decision"; missing: string; prose: string }
  | { outcome: "error"; prose: string };

/** Honest failure copy. Never claims investigation started; never names internals. */
function errorProse(actorPhrase: string): string {
  return (
    `I recognized this as work for ${actorPhrase}, but I couldn't finish ` +
    "preparing the task just now. Nothing was filed yet. Please send the " +
    "request once more."
  );
}

function missingDecisionProse(actorPhrase: string, missing: string): string {
  return (
    `I'm ready to hand this to ${actorPhrase}, but one decision is needed ` +
    `first: ${missing}`
  );
}

function successProse(title: string, assignee: string): string {
  return `This is ready for your Accept: "${title}" for ${assignee}.`;
}

/**
 * Judgment contract: pick the owner (and project when clear), or name the one
 * unresolved decision. The model never authors the task itself.
 */
const JUDGMENT_SYSTEM_PROMPT = [
  "You decide WHO should own one explicitly delegated piece of work.",
  "Reply with ONLY a single JSON object. No prose, no markdown, no code fences.",
  "",
  "When an appropriate owner exists:",
  '{"canResolve": true,',
  ' "assigneeAgentName": "<exact name from the roster>" OR "assigneeRole": "<functional role>",',
  ' "projectName": "<one of the known project names, ONLY if the request clearly belongs to it>"}',
  "",
  "When it cannot be resolved:",
  '{"canResolve": false, "missingDecision": "<the one specific unresolved decision>"}',
  "",
  "Rules:",
  "- Choose from the roster by role fit for the requested work. When the",
  "  delegate phrase names a team, pick the best-fit member, or use",
  "  assigneeRole for the function.",
  "- Never invent names that are not on the roster.",
  "- Omit projectName when unsure; never guess.",
  "- If no appropriate worker exists, set canResolve false and name the ONE",
  "  specific missing decision.",
].join("\n");

const MAX_TITLE_CHARS = 160;
const MAX_DESCRIPTION_CHARS = 2000;

/** Strip platform block markers and control chars; collapse whitespace. */
function sanitizeCardText(raw: string, maxChars: number): string {
  return raw
    .replace(/%%[A-Z_/]+%%/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Deterministic title: the work clause of the founder's sentence, with the
 * delegation frame ("Have the engineering team ...") stripped when it leads.
 * "Have the engineering team look into why X" -> "Look into why X".
 */
export function buildDelegationWorkTitle(userMessageBody: string, actorPhrase: string): string {
  const sentence = sanitizeCardText(userMessageBody, 600);
  const frame = new RegExp(
    String.raw`^\s*(?:please\s+|can you\s+|could you\s+|i want you to\s+|i need you to\s+)?` +
      String.raw`(?:have|ask|tell|get|let)\s+${escapeRegExp(actorPhrase)}\s+(?:to\s+)?`,
    "i",
  );
  const stripped = sentence.replace(frame, "").trim();
  const base = stripped.length >= 8 ? stripped : sentence;
  const capitalized = base.charAt(0).toUpperCase() + base.slice(1);
  return sanitizeCardText(capitalized.replace(/[.!?\s]+$/, ""), MAX_TITLE_CHARS);
}

/** Deterministic card construction from the sentence plus a valid judgment. */
export function buildDelegationTaskRecommendation(input: {
  userMessageBody: string;
  actorPhrase: string;
  assigneeAgentName?: string;
  assigneeRole?: string;
  projectName?: string;
}): RoomRecommendationPayload {
  const title = buildDelegationWorkTitle(input.userMessageBody, input.actorPhrase);
  return {
    title,
    description: sanitizeCardText(
      `Delegated by the founder to ${input.actorPhrase}. Request, verbatim: ${input.userMessageBody}`,
      MAX_DESCRIPTION_CHARS,
    ),
    kind: "task",
    assigneeAgentName: input.assigneeAgentName,
    assigneeRole: input.assigneeAgentName ? undefined : input.assigneeRole,
    projectName: input.projectName,
    sourceExcerpt: input.userMessageBody.slice(0, 200),
  };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type DelegationJudgment =
  | { canResolve: true; assigneeAgentName?: string; assigneeRole?: string; projectName?: string }
  | { canResolve: false; missingDecision: string };

/**
 * Judgment call plus validation; never throws. `canResolve: null` means the
 * judgment step itself failed (transport, parse, or validation) and the
 * caller must surface an honest error.
 */
export async function judgeDelegationAssignment(
  chat: DelegationJudgmentChat,
  input: DelegationMaterializationInput,
): Promise<DelegationJudgment | { canResolve: null }> {
  const activeRoster = input.roster.filter(
    (member) => member.status !== "terminated" && member.name.trim().length > 0,
  );
  const rosterLines = activeRoster.map(
    (member) => `- ${member.name} (${member.role || "unknown role"}, ${member.status})`,
  );
  const projectLines = (input.projectNames ?? []).filter((name) => name.trim().length > 0);

  const userPayload = [
    `Founder's request (verbatim): ${input.userMessageBody}`,
    `Delegate named by the founder: ${input.actorPhrase}`,
    "",
    "Staffed roster:",
    ...(rosterLines.length ? rosterLines : ["- (no staffed workers)"]),
    "",
    ...(projectLines.length ? ["Known projects:", ...projectLines.map((p) => `- ${p}`)] : []),
  ].join("\n");

  let raw = "";
  try {
    raw = await chat(JUDGMENT_SYSTEM_PROMPT, [{ role: "user", content: userPayload }]);
  } catch (error) {
    logger.warn({ err: error }, "delegation judgment llm call failed");
    return { canResolve: null };
  }

  const parsed = parseJsonObject(raw);
  if (!parsed) {
    logger.warn({ rawLength: raw.length }, "delegation judgment output unparseable");
    return { canResolve: null };
  }

  if (parsed.canResolve === false) {
    const missing =
      typeof parsed.missingDecision === "string" && parsed.missingDecision.trim()
        ? sanitizeCardText(parsed.missingDecision, 300)
        : "which worker should own this";
    return { canResolve: false, missingDecision: missing };
  }

  // Case-insensitive resolution back to the roster's canonical casing: the
  // right person with the wrong casing is not a failure.
  const rosterByLowerName = new Map(
    activeRoster.map((member) => [member.name.toLowerCase(), member.name]),
  );
  const assigneeAgentName =
    typeof parsed.assigneeAgentName === "string"
      ? rosterByLowerName.get(parsed.assigneeAgentName.trim().toLowerCase())
      : undefined;
  const assigneeRole =
    typeof parsed.assigneeRole === "string" && parsed.assigneeRole.trim()
      ? sanitizeCardText(parsed.assigneeRole, 80)
      : undefined;
  const knownProjects = new Map(projectLines.map((name) => [name.toLowerCase(), name]));
  const projectName =
    typeof parsed.projectName === "string"
      ? knownProjects.get(parsed.projectName.trim().toLowerCase())
      : undefined;

  if (!assigneeAgentName && !assigneeRole) {
    logger.warn({}, "delegation judgment output failed validation");
    return { canResolve: null };
  }

  return { canResolve: true, assigneeAgentName, assigneeRole, projectName };
}

export async function materializeDelegationRecommendation(
  chat: DelegationJudgmentChat,
  input: DelegationMaterializationInput,
): Promise<DelegationMaterializationResult> {
  const judgment = await judgeDelegationAssignment(chat, input);

  if (judgment.canResolve === null) {
    return { outcome: "error", prose: errorProse(input.actorPhrase) };
  }
  if (judgment.canResolve === false) {
    return {
      outcome: "missing_decision",
      missing: judgment.missingDecision,
      prose: missingDecisionProse(input.actorPhrase, judgment.missingDecision),
    };
  }

  const recommendation = buildDelegationTaskRecommendation({
    userMessageBody: input.userMessageBody,
    actorPhrase: input.actorPhrase,
    assigneeAgentName: judgment.assigneeAgentName,
    assigneeRole: judgment.assigneeRole,
    projectName: judgment.projectName,
  });

  return {
    outcome: "materialized",
    recommendation,
    prose: successProse(
      recommendation.title,
      judgment.assigneeAgentName ?? judgment.assigneeRole ?? input.actorPhrase,
    ),
  };
}
