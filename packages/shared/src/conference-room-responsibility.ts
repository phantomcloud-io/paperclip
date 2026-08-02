export type ResponsibilityKind =
  | "knowledge_retrieval"
  | "produce_work"
  | "organization_judgment"
  | "capability_gap"
  | "general";

export type RoomResponsibility = {
  kind: ResponsibilityKind;
  owner?: "proxy";
  needsApproval?: boolean;
  backgroundAllowed?: boolean;
};

const VALID_KINDS = new Set<ResponsibilityKind>([
  "knowledge_retrieval",
  "produce_work",
  "organization_judgment",
  "capability_gap",
  "general",
]);

const RESPONSIBILITY_BLOCK_RE = /%%RESPONSIBILITY%%([\s\S]*?)%%\/RESPONSIBILITY%%/i;

export const RESPONSIBILITY_OPEN_RE = /%%RESPONSIBILITY%%/i;

function parseResponsibilityKind(raw: unknown): ResponsibilityKind | null {
  if (typeof raw !== "string") return null;
  return VALID_KINDS.has(raw as ResponsibilityKind) ? (raw as ResponsibilityKind) : null;
}

function parseOptionalBoolean(raw: unknown): boolean | undefined {
  if (raw === true || raw === false) return raw;
  return undefined;
}

function parseOptionalOwner(raw: unknown): "proxy" | undefined {
  return raw === "proxy" ? "proxy" : undefined;
}

/** Strip %%RESPONSIBILITY%% … %%/RESPONSIBILITY%% and parse whitelisted JSON. */
export function parseRoomResponsibility(response: string): {
  cleanedBody: string;
  responsibility: RoomResponsibility | null;
} {
  const match = RESPONSIBILITY_BLOCK_RE.exec(response);
  if (!match) {
    return { cleanedBody: response.trim(), responsibility: null };
  }

  const cleanedBody = response.replace(RESPONSIBILITY_BLOCK_RE, "").trim();
  const raw = match[1]?.trim() ?? "";
  if (!raw) {
    return { cleanedBody, responsibility: null };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const kind = parseResponsibilityKind(parsed.kind);
    if (!kind) {
      return { cleanedBody, responsibility: null };
    }

    return {
      cleanedBody,
      responsibility: {
        kind,
        owner: parseOptionalOwner(parsed.owner),
        needsApproval: parseOptionalBoolean(parsed.needsApproval),
        backgroundAllowed: parseOptionalBoolean(parsed.backgroundAllowed),
      },
    };
  } catch {
    return { cleanedBody, responsibility: null };
  }
}

export function isKnowledgeRetrievalResponsibility(
  responsibility: RoomResponsibility | null,
): boolean {
  return responsibility?.kind === "knowledge_retrieval";
}
