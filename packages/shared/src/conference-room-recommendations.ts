export type RoomRecommendationKind = "task" | "knowledge_update" | "brainstorm_summary";

export type RoomKnowledgeEntryType = "decision_log" | "concept" | "runbook" | "other";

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
  /** Create or reuse a company project on Accept. */
  projectName?: string;
  /** Git remote for new project primary workspace (optional). */
  repoUrl?: string;
  /** Parent issue identifier, e.g. PHA-1015. */
  parentIssueIdentifier?: string;
  /** Wake/re-assign an existing issue instead of creating a new task on Accept. */
  existingIssueIdentifier?: string;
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
  decidedAt?: string;
};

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
    const repoUrl = typeof parsed.repoUrl === "string" ? parsed.repoUrl.trim() : undefined;
    const parentIssueIdentifier =
      typeof parsed.parentIssueIdentifier === "string"
        ? parsed.parentIssueIdentifier.trim()
        : undefined;
    const existingIssueIdentifier =
      typeof parsed.existingIssueIdentifier === "string"
        ? parsed.existingIssueIdentifier.trim()
        : undefined;
    const kind =
      parsed.kind === "knowledge_update" ||
      parsed.kind === "brainstorm_summary" ||
      parsed.kind === "task"
        ? parsed.kind
        : undefined;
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
        repoUrl: repoUrl || undefined,
        parentIssueIdentifier: parentIssueIdentifier || undefined,
        existingIssueIdentifier: existingIssueIdentifier || undefined,
      },
    };
  } catch {
    return { cleanedBody, recommendation: null };
  }
}

/** Hide structured facilitator blocks while SSE chunks are still streaming. */
export function splitStreamingFacilitatorContent(raw: string): {
  displayBody: string;
  streamingRecommendation: RoomRecommendationPayload | null;
  recommendationLoading: boolean;
} {
  const withoutActions = raw.replace(FACILITATOR_ACTION_SIGNAL_RE, "");
  const complete = parseRoomRecommendation(withoutActions);
  if (complete.recommendation) {
    return {
      displayBody: complete.cleanedBody,
      streamingRecommendation: complete.recommendation,
      recommendationLoading: false,
    };
  }

  const openIndex = withoutActions.search(RECOMMENDATION_OPEN_RE);
  if (openIndex >= 0) {
    return {
      displayBody: withoutActions.slice(0, openIndex).trim(),
      streamingRecommendation: null,
      recommendationLoading: true,
    };
  }

  return {
    displayBody: withoutActions.trim(),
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
  const kind =
    row.kind === "knowledge_update" ||
    row.kind === "brainstorm_summary" ||
    row.kind === "task"
      ? row.kind
      : undefined;
  const entryType =
    row.entryType === "decision_log" ||
    row.entryType === "concept" ||
    row.entryType === "runbook" ||
    row.entryType === "other"
      ? row.entryType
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
    repoUrl: typeof row.repoUrl === "string" ? row.repoUrl : undefined,
    parentIssueIdentifier:
      typeof row.parentIssueIdentifier === "string" ? row.parentIssueIdentifier : undefined,
    existingIssueIdentifier:
      typeof row.existingIssueIdentifier === "string" ? row.existingIssueIdentifier : undefined,
    status,
    issueId: typeof row.issueId === "string" ? row.issueId : undefined,
    issueIdentifier: typeof row.issueIdentifier === "string" ? row.issueIdentifier : undefined,
    decidedAt: typeof row.decidedAt === "string" ? row.decidedAt : undefined,
  };
}
