/**
 * Governed delegation materialization (founder GO 2026-08-09, replay-7 trace).
 *
 * The invariant this enforces, together with the route's owned-work
 * suppression: delegation recognized -> Proxy self-execution prohibited ->
 * the governed delegation object either materializes or explicitly fails
 * with the unresolved requirement. There is no third state where Proxy says
 * it will delegate and creates nothing.
 *
 * Replay 7 proved the conversational model can ignore even a post-history
 * directive when the transcript teaches the wrong continuation. This step is
 * NOT "ask the same model again and hope harder": it is a constrained
 * judgment call whose output contract is the task recommendation JSON, not
 * conversational prose. Judgment stays real inside the constraint: the
 * assignee is resolved from the live staffed roster, the project from the
 * known project names, and when a required decision cannot be resolved the
 * result surfaces that specific missing decision instead of inventing.
 *
 * Nothing here is hard-coded to any team, sentence, or vendor.
 */
import type { RoomRecommendationPayload } from "@paperclipai/shared";
import { streamBoardChatLlm } from "./board-chat-llm-stream.js";
import { logger } from "../middleware/logger.js";

export type DelegationLlmConfig = {
  provider: string;
  model: string;
  apiKey?: string;
  apiBaseUrl?: string;
  bedrock?: unknown;
};

export type DelegationRosterMember = {
  name: string;
  role: string;
  status: string;
};

export type DelegationMaterializationInput = {
  llm: DelegationLlmConfig;
  /** The founder's own words for the delegate ("the engineering team"). */
  actorPhrase: string;
  /** The founder's complete request, verbatim. */
  userMessageBody: string;
  /** Live staffed roster; the assignee must come from here (or be a role). */
  roster: ReadonlyArray<DelegationRosterMember>;
  /** Known project names; projectName may only be one of these. */
  projectNames?: ReadonlyArray<string>;
  signal?: AbortSignal;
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

const MATERIALIZATION_SYSTEM_PROMPT = [
  "You convert an explicit delegation request into exactly ONE governed task.",
  "Reply with ONLY a single JSON object. No prose, no markdown, no code fences.",
  "",
  "Schema when the task can be created:",
  '{"canMaterialize": true, "title": "<short imperative task title>",',
  ' "description": "<what the delegate must do, from the request>",',
  ' "assigneeAgentName": "<exact name from the roster>" OR "assigneeRole": "<functional role>",',
  ' "projectName": "<one of the known project names, ONLY if the request clearly belongs to it>"}',
  "",
  "Schema when it cannot:",
  '{"canMaterialize": false, "missingDecision": "<the one specific unresolved decision>"}',
  "",
  "Rules:",
  "- The assignee MUST be an appropriate worker for the requested work, chosen",
  "  from the roster by role fit. When the delegate phrase names a team, pick",
  "  the best-fit member (or use assigneeRole for the function).",
  "- Never invent names that are not on the roster.",
  "- Never pick a project the request does not clearly belong to; omit",
  "  projectName when unsure.",
  "- The title and description must describe the requested work itself,",
  "  never your own retrieval or this conversion step.",
  "- If the roster has no appropriate worker, or the work cannot be",
  "  reconstructed from the request, set canMaterialize false with the ONE",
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

export async function materializeDelegationRecommendation(
  input: DelegationMaterializationInput,
): Promise<DelegationMaterializationResult> {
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
    raw = await streamBoardChatLlm({
      provider: input.llm.provider,
      model: input.llm.model,
      apiKey: input.llm.apiKey,
      apiBaseUrl: input.llm.apiBaseUrl,
      bedrock: input.llm.bedrock as never,
      systemPrompt: MATERIALIZATION_SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPayload }],
      signal: input.signal,
      onChunk: () => {},
    } as Parameters<typeof streamBoardChatLlm>[0]);
  } catch (error) {
    logger.warn({ err: error }, "delegation materialization llm call failed");
    return { outcome: "error", prose: errorProse(input.actorPhrase) };
  }

  const parsed = parseJsonObject(raw);
  if (!parsed) {
    logger.warn({ rawLength: raw.length }, "delegation materialization output unparseable");
    return { outcome: "error", prose: errorProse(input.actorPhrase) };
  }

  if (parsed.canMaterialize === false) {
    const missing =
      typeof parsed.missingDecision === "string" && parsed.missingDecision.trim()
        ? parsed.missingDecision.trim()
        : "which worker should own this";
    return {
      outcome: "missing_decision",
      missing,
      prose: missingDecisionProse(input.actorPhrase, missing),
    };
  }

  const title =
    typeof parsed.title === "string" ? sanitizeCardText(parsed.title, MAX_TITLE_CHARS) : "";
  const description =
    typeof parsed.description === "string"
      ? sanitizeCardText(parsed.description, MAX_DESCRIPTION_CHARS)
      : "";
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
      ? parsed.assigneeRole.trim()
      : undefined;
  const knownProjects = new Set(projectLines);
  const projectName =
    typeof parsed.projectName === "string" && knownProjects.has(parsed.projectName.trim())
      ? parsed.projectName.trim()
      : undefined;

  if (!title || (!assigneeAgentName && !assigneeRole)) {
    logger.warn(
      {
        hasTitle: Boolean(title),
        hasAssignee: Boolean(assigneeAgentName || assigneeRole),
      },
      "delegation materialization output failed validation",
    );
    return { outcome: "error", prose: errorProse(input.actorPhrase) };
  }

  const recommendation: RoomRecommendationPayload = {
    title,
    description: description || undefined,
    kind: "task",
    assigneeAgentName,
    assigneeRole: assigneeAgentName ? undefined : assigneeRole,
    projectName,
    sourceExcerpt: input.userMessageBody.slice(0, 200),
  };

  return {
    outcome: "materialized",
    recommendation,
    prose: successProse(title, assigneeAgentName ?? assigneeRole ?? input.actorPhrase),
  };
}
