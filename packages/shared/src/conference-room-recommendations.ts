export type RoomRecommendationPayload = {
  title: string;
  description?: string;
  assigneeAgentId?: string;
  assigneeAgentName?: string;
  assigneeRole?: string;
  /** Create or reuse a company project on Accept. */
  projectName?: string;
  /** Git remote for new project primary workspace (optional). */
  repoUrl?: string;
  /** Parent issue identifier, e.g. PHA-1015. */
  parentIssueIdentifier?: string;
};

export type RoomRecommendationRecord = RoomRecommendationPayload & {
  status: "pending" | "accepted" | "dismissed";
  issueId?: string;
  issueIdentifier?: string;
  decidedAt?: string;
};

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

    return {
      cleanedBody,
      recommendation: {
        title,
        description: description || undefined,
        assigneeAgentId: assigneeAgentId || undefined,
        assigneeAgentName: assigneeAgentName || undefined,
        assigneeRole: assigneeRole || undefined,
        projectName: projectName || undefined,
        repoUrl: repoUrl || undefined,
        parentIssueIdentifier: parentIssueIdentifier || undefined,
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
  return {
    title,
    description: typeof row.description === "string" ? row.description : undefined,
    assigneeAgentId: typeof row.assigneeAgentId === "string" ? row.assigneeAgentId : undefined,
    assigneeAgentName:
      typeof row.assigneeAgentName === "string" ? row.assigneeAgentName : undefined,
    assigneeRole: typeof row.assigneeRole === "string" ? row.assigneeRole : undefined,
    projectName: typeof row.projectName === "string" ? row.projectName : undefined,
    repoUrl: typeof row.repoUrl === "string" ? row.repoUrl : undefined,
    parentIssueIdentifier:
      typeof row.parentIssueIdentifier === "string" ? row.parentIssueIdentifier : undefined,
    status,
    issueId: typeof row.issueId === "string" ? row.issueId : undefined,
    issueIdentifier: typeof row.issueIdentifier === "string" ? row.issueIdentifier : undefined,
    decidedAt: typeof row.decidedAt === "string" ? row.decidedAt : undefined,
  };
}
