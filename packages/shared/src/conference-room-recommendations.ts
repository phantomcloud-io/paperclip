import {
  parseRoomResponsibility,
  RESPONSIBILITY_OPEN_RE,
} from "./conference-room-responsibility.js";

export type RoomRecommendationKind =
  | "task"
  | "knowledge_update"
  | "brainstorm_summary"
  /** Founder Accept hires every member — not one-off task dispatch. */
  | "staff_team"
  /** Structural workspace change — create/rename/archive projects (Accept handler later). */
  | "organization_change";

/** organization_change action — create, rename, or archive a project. */
export type OrganizationChangeAction = "create_project" | "rename_project" | "archive_project";

export type RoomKnowledgeEntryType = "decision_log" | "concept" | "runbook" | "other";

/** One seat in a staff_team recommendation. */
export type RoomTeamMemberProposal = {
  /** Display name for the new agent (required). */
  name: string;
  /**
   * Host role enum when known (engineer, pm, designer, …).
   * Free-form titles go in `title` / `capabilities`.
   */
  role?: string;
  title?: string;
  /** Short charter — what this seat owns. */
  capabilities?: string;
};

export type RoomRecommendationPayload = {
  title: string;
  description?: string;
  kind?: RoomRecommendationKind;
  assigneeAgentId?: string;
  assigneeAgentName?: string;
  assigneeRole?: string;
  /** Suggested wiki path for knowledge_update recommendations. */
  wikiPath?: string;
  entryType?: RoomKnowledgeEntryType;
  /** Short quote from the room — not the full transcript. */
  sourceExcerpt?: string;
  /** Create or reuse a company project on Accept; rename/archive target by current name. */
  projectName?: string;
  /** organization_change rename/archive: target project id when name is ambiguous. */
  targetProjectId?: string;
  /** organization_change rename: new project name (falls back to title). */
  newProjectName?: string;
  /** organization_change: what to do on Accept. */
  action?: OrganizationChangeAction;
  /** organization_change: why this structural change is suggested. */
  reason?: string;
  /** organization_change: expected upside if the founder accepts. */
  benefit?: string;
  /** Git remote for new project primary workspace (optional). */
  repoUrl?: string;
  /** Parent issue identifier, e.g. PHA-1015. */
  parentIssueIdentifier?: string;
  /** Wake/re-assign an existing issue instead of creating a new task on Accept. */
  existingIssueIdentifier?: string;
  /** staff_team: seats to hire on Accept (2–12). */
  members?: RoomTeamMemberProposal[];
};

export function isKnowledgeUpdateRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  return recommendation?.kind === "knowledge_update";
}

export function isBrainstormSummaryRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  return recommendation?.kind === "brainstorm_summary";
}

export { recommendationKindLabel } from "./conference-room-modes.js";

export type RoomRecommendationRecord = RoomRecommendationPayload & {
  status: "pending" | "accepted" | "dismissed";
  issueId?: string;
  issueIdentifier?: string;
  /** organization_change Accept — created or target project id. */
  projectId?: string;
  /** staff_team Accept — created or reused agent ids. */
  agentIds?: string[];
  decidedAt?: string;
};

export function isStaffTeamRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  return recommendation?.kind === "staff_team";
}

export function isOrganizationChangeRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  return recommendation?.kind === "organization_change";
}

function parseTeamMembers(raw: unknown): RoomTeamMemberProposal[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const members: RoomTeamMemberProposal[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!name) continue;
    members.push({
      name,
      role: typeof row.role === "string" ? row.role.trim() || undefined : undefined,
      title: typeof row.title === "string" ? row.title.trim() || undefined : undefined,
      capabilities:
        typeof row.capabilities === "string" ? row.capabilities.trim() || undefined : undefined,
    });
  }
  return members.length > 0 ? members : undefined;
}

function parseRecommendationKind(raw: unknown): RoomRecommendationKind | undefined {
  if (
    raw === "knowledge_update" ||
    raw === "brainstorm_summary" ||
    raw === "task" ||
    raw === "staff_team" ||
    raw === "organization_change"
  ) {
    return raw;
  }
  return undefined;
}

function parseOrganizationChangeAction(raw: unknown): OrganizationChangeAction | undefined {
  if (
    raw === "create_project" ||
    raw === "rename_project" ||
    raw === "archive_project"
  ) {
    return raw;
  }
  return undefined;
}

function hasResolvableOrganizationProject(input: {
  projectName?: string;
  targetProjectId?: string;
}): boolean {
  return Boolean(input.projectName?.trim() || input.targetProjectId?.trim());
}

function isValidOrganizationChangeRecommendation(input: {
  action: OrganizationChangeAction;
  title: string;
  projectName?: string;
  targetProjectId?: string;
  newProjectName?: string;
}): boolean {
  switch (input.action) {
    case "create_project":
      return Boolean(input.projectName?.trim());
    case "rename_project":
      return (
        hasResolvableOrganizationProject(input) &&
        Boolean((input.newProjectName?.trim() || input.title.trim()))
      );
    case "archive_project":
      return hasResolvableOrganizationProject(input);
  }
}

export type RoomCompletionSummaryPrompt = {
  issueId: string;
  issueIdentifier?: string;
  sourceRecommendationMessageId: string;
  assigneeAgentName?: string;
  status: "pending" | "accepted" | "dismissed";
};

export function readRoomCompletionSummaryPrompt(
  metadata: Record<string, unknown> | null | undefined,
): RoomCompletionSummaryPrompt | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata.completionSummaryPrompt;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const issueId = typeof row.issueId === "string" ? row.issueId : "";
  const sourceRecommendationMessageId =
    typeof row.sourceRecommendationMessageId === "string" ? row.sourceRecommendationMessageId : "";
  if (!issueId || !sourceRecommendationMessageId) return null;
  const status =
    row.status === "accepted" || row.status === "dismissed" ? row.status : "pending";
  return {
    issueId,
    issueIdentifier: typeof row.issueIdentifier === "string" ? row.issueIdentifier : undefined,
    sourceRecommendationMessageId,
    assigneeAgentName:
      typeof row.assigneeAgentName === "string" ? row.assigneeAgentName : undefined,
    status,
  };
}

const RECOMMENDATION_BLOCK_RE =
  /%%RECOMMENDATION%%([\s\S]*?)%%\/RECOMMENDATION%%/i;

const FACILITATOR_ACTION_SIGNAL_RE = /%%ACTIONS%%[\s\S]*?%%\/ACTIONS%%/gi;
const RECOMMENDATION_OPEN_RE = /%%RECOMMENDATION%%/i;

export function stripFacilitatorActionSignals(response: string): string {
  return response.replace(FACILITATOR_ACTION_SIGNAL_RE, "").trim();
}

export function parseRoomRecommendation(response: string): {
  cleanedBody: string;
  recommendation: RoomRecommendationPayload | null;
} {
  const withoutActions = response.replace(FACILITATOR_ACTION_SIGNAL_RE, "");
  const match = RECOMMENDATION_BLOCK_RE.exec(withoutActions);
  if (!match) {
    return { cleanedBody: withoutActions.trim(), recommendation: null };
  }

  const cleanedBody = withoutActions.replace(RECOMMENDATION_BLOCK_RE, "").trim();
  const raw = match[1]?.trim() ?? "";
  if (!raw) {
    return { cleanedBody, recommendation: null };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    if (!title) {
      return { cleanedBody, recommendation: null };
    }
    const description =
      typeof parsed.description === "string" ? parsed.description.trim() : undefined;
    const assigneeAgentId =
      typeof parsed.assigneeAgentId === "string" ? parsed.assigneeAgentId.trim() : undefined;
    const assigneeAgentName =
      typeof parsed.assigneeAgentName === "string" ? parsed.assigneeAgentName.trim() : undefined;
    const assigneeRole =
      typeof parsed.assigneeRole === "string" ? parsed.assigneeRole.trim() : undefined;
    const projectName =
      typeof parsed.projectName === "string" ? parsed.projectName.trim() : undefined;
    const targetProjectId =
      typeof parsed.projectId === "string"
        ? parsed.projectId.trim()
        : typeof parsed.targetProjectId === "string"
          ? parsed.targetProjectId.trim()
          : undefined;
    const newProjectName =
      typeof parsed.newProjectName === "string" ? parsed.newProjectName.trim() : undefined;
    const repoUrl = typeof parsed.repoUrl === "string" ? parsed.repoUrl.trim() : undefined;
    const parentIssueIdentifier =
      typeof parsed.parentIssueIdentifier === "string"
        ? parsed.parentIssueIdentifier.trim()
        : undefined;
    const existingIssueIdentifier =
      typeof parsed.existingIssueIdentifier === "string"
        ? parsed.existingIssueIdentifier.trim()
        : undefined;
    const kind = parseRecommendationKind(parsed.kind);
    const wikiPath = typeof parsed.wikiPath === "string" ? parsed.wikiPath.trim() : undefined;
    const entryType =
      parsed.entryType === "decision_log" ||
      parsed.entryType === "concept" ||
      parsed.entryType === "runbook" ||
      parsed.entryType === "other"
        ? parsed.entryType
        : undefined;
    const sourceExcerpt =
      typeof parsed.sourceExcerpt === "string" ? parsed.sourceExcerpt.trim() : undefined;
    const members = parseTeamMembers(parsed.members);
    const action = parseOrganizationChangeAction(parsed.action);
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : undefined;
    const benefit = typeof parsed.benefit === "string" ? parsed.benefit.trim() : undefined;

    if (kind === "organization_change") {
      if (
        !action ||
        !isValidOrganizationChangeRecommendation({
          action,
          title,
          projectName,
          targetProjectId,
          newProjectName,
        })
      ) {
        return { cleanedBody, recommendation: null };
      }
    }

    return {
      cleanedBody,
      recommendation: {
        title,
        description: description || undefined,
        kind,
        assigneeAgentId: assigneeAgentId || undefined,
        assigneeAgentName: assigneeAgentName || undefined,
        assigneeRole: assigneeRole || undefined,
        wikiPath: wikiPath || undefined,
        entryType,
        sourceExcerpt: sourceExcerpt || undefined,
        projectName: projectName || undefined,
        targetProjectId: targetProjectId || undefined,
        newProjectName: newProjectName || undefined,
        action: kind === "organization_change" ? action : undefined,
        reason: reason || undefined,
        benefit: benefit || undefined,
        repoUrl: repoUrl || undefined,
        parentIssueIdentifier: parentIssueIdentifier || undefined,
        existingIssueIdentifier: existingIssueIdentifier || undefined,
        members,
      },
    };
  } catch {
    return { cleanedBody, recommendation: null };
  }
}

function stripStreamingResponsibilityBlock(withoutActions: string): string {
  const parsed = parseRoomResponsibility(withoutActions);
  if (parsed.responsibility) {
    return parsed.cleanedBody;
  }

  const openIndex = withoutActions.search(RESPONSIBILITY_OPEN_RE);
  if (openIndex >= 0) {
    return withoutActions.slice(0, openIndex).trim();
  }

  return withoutActions.trim();
}

/** Hide structured facilitator blocks while SSE chunks are still streaming. */
export function splitStreamingFacilitatorContent(raw: string): {
  displayBody: string;
  streamingRecommendation: RoomRecommendationPayload | null;
  recommendationLoading: boolean;
} {
  const withoutActions = raw.replace(FACILITATOR_ACTION_SIGNAL_RE, "");
  const withoutResponsibility = stripStreamingResponsibilityBlock(withoutActions);
  const complete = parseRoomRecommendation(withoutResponsibility);
  if (complete.recommendation) {
    return {
      displayBody: complete.cleanedBody,
      streamingRecommendation: complete.recommendation,
      recommendationLoading: false,
    };
  }

  const openIndex = withoutResponsibility.search(RECOMMENDATION_OPEN_RE);
  if (openIndex >= 0) {
    return {
      displayBody: withoutResponsibility.slice(0, openIndex).trim(),
      streamingRecommendation: null,
      recommendationLoading: true,
    };
  }

  return {
    displayBody: withoutResponsibility.trim(),
    streamingRecommendation: null,
    recommendationLoading: false,
  };
}

export function readRoomRecommendation(
  metadata: Record<string, unknown> | null | undefined,
): RoomRecommendationRecord | null {
  if (!metadata || typeof metadata !== "object") return null;
  const rec = metadata.recommendation;
  if (!rec || typeof rec !== "object") return null;
  const row = rec as Record<string, unknown>;
  const title = typeof row.title === "string" ? row.title : "";
  if (!title) return null;
  const status =
    row.status === "accepted" || row.status === "dismissed" ? row.status : "pending";
  const kind = parseRecommendationKind(row.kind);
  const entryType =
    row.entryType === "decision_log" ||
    row.entryType === "concept" ||
    row.entryType === "runbook" ||
    row.entryType === "other"
      ? row.entryType
      : undefined;
  const members = parseTeamMembers(row.members);
  const agentIds = Array.isArray(row.agentIds)
    ? row.agentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : undefined;

  return {
    title,
    description: typeof row.description === "string" ? row.description : undefined,
    kind,
    assigneeAgentId: typeof row.assigneeAgentId === "string" ? row.assigneeAgentId : undefined,
    assigneeAgentName:
      typeof row.assigneeAgentName === "string" ? row.assigneeAgentName : undefined,
    assigneeRole: typeof row.assigneeRole === "string" ? row.assigneeRole : undefined,
    wikiPath: typeof row.wikiPath === "string" ? row.wikiPath : undefined,
    entryType,
    sourceExcerpt: typeof row.sourceExcerpt === "string" ? row.sourceExcerpt : undefined,
    projectName: typeof row.projectName === "string" ? row.projectName : undefined,
    targetProjectId:
      typeof row.targetProjectId === "string"
        ? row.targetProjectId
        : typeof row.projectId === "string" && row.action !== "create_project"
          ? row.projectId
          : undefined,
    newProjectName: typeof row.newProjectName === "string" ? row.newProjectName : undefined,
    action: parseOrganizationChangeAction(row.action),
    reason: typeof row.reason === "string" ? row.reason : undefined,
    benefit: typeof row.benefit === "string" ? row.benefit : undefined,
    repoUrl: typeof row.repoUrl === "string" ? row.repoUrl : undefined,
    parentIssueIdentifier:
      typeof row.parentIssueIdentifier === "string" ? row.parentIssueIdentifier : undefined,
    existingIssueIdentifier:
      typeof row.existingIssueIdentifier === "string" ? row.existingIssueIdentifier : undefined,
    members,
    status,
    issueId: typeof row.issueId === "string" ? row.issueId : undefined,
    issueIdentifier: typeof row.issueIdentifier === "string" ? row.issueIdentifier : undefined,
    projectId: typeof row.projectId === "string" ? row.projectId : undefined,
    agentIds: agentIds && agentIds.length > 0 ? agentIds : undefined,
    decidedAt: typeof row.decidedAt === "string" ? row.decidedAt : undefined,
  };
}
