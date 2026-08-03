export type ResponsibilityKind =
  | "knowledge_retrieval"
  | "produce_work"
  | "organization_judgment"
  | "capability_gap"
  | "general";

export type RoomResponsibilityOwner = "proxy";

/**
 * Structured responsibility block emitted by the facilitator LLM each turn.
 * Host policy reads this block — English prose is presentation only.
 *
 * When kind=knowledge_retrieval and (answered !== true || grounded !== true),
 * the host must enqueue owned investigation or inline grounded rewrite (see
 * conference-room-responsibility-policy / owned-work apply path).
 */
export type RoomResponsibility = {
  kind: ResponsibilityKind;
  owner?: RoomResponsibilityOwner;
  /** Whether a definitive answer was produced this turn. */
  answered?: boolean;
  /** Whether the answer cites supplied evidence (paths / chunkIds). */
  grounded?: boolean;
  needsApproval?: boolean;
  backgroundAllowed?: boolean;
};

export type RoomResponsibilityParseResult = {
  cleanedBody: string;
  responsibility: RoomResponsibility | null;
  /** Matched %%RESPONSIBILITY%% … %%/RESPONSIBILITY%% delimiters. */
  blockPresent: boolean;
  /** Parsed JSON with a whitelisted kind (and optional fields). */
  blockValid: boolean;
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

function parseOptionalOwner(raw: unknown): RoomResponsibilityOwner | undefined {
  return raw === "proxy" ? "proxy" : undefined;
}

/** Strip %%RESPONSIBILITY%% … %%/RESPONSIBILITY%% and parse whitelisted JSON. */
export function parseRoomResponsibility(response: string): RoomResponsibilityParseResult {
  const match = RESPONSIBILITY_BLOCK_RE.exec(response);
  if (!match) {
    return {
      cleanedBody: response.trim(),
      responsibility: null,
      blockPresent: false,
      blockValid: false,
    };
  }

  const cleanedBody = response.replace(RESPONSIBILITY_BLOCK_RE, "").trim();
  const raw = match[1]?.trim() ?? "";
  if (!raw) {
    return { cleanedBody, responsibility: null, blockPresent: true, blockValid: false };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const kind = parseResponsibilityKind(parsed.kind);
    if (!kind) {
      return { cleanedBody, responsibility: null, blockPresent: true, blockValid: false };
    }

    return {
      cleanedBody,
      blockPresent: true,
      blockValid: true,
      responsibility: {
        kind,
        owner: parseOptionalOwner(parsed.owner),
        answered: parseOptionalBoolean(parsed.answered),
        grounded: parseOptionalBoolean(parsed.grounded),
        needsApproval: parseOptionalBoolean(parsed.needsApproval),
        backgroundAllowed: parseOptionalBoolean(parsed.backgroundAllowed),
      },
    };
  } catch {
    return { cleanedBody, responsibility: null, blockPresent: true, blockValid: false };
  }
}

export function isKnowledgeRetrievalResponsibility(
  responsibility: RoomResponsibility | null,
): boolean {
  return responsibility?.kind === "knowledge_retrieval";
}

/** Definitive, evidence-backed retrieval answer — host may passthrough prose. */
export function isKnowledgeRetrievalComplete(
  responsibility: RoomResponsibility | null,
): boolean {
  return (
    isKnowledgeRetrievalResponsibility(responsibility) &&
    responsibility!.answered === true &&
    responsibility!.grounded === true
  );
}

/** Retrieval turn that still needs host-owned investigation or inline rewrite. */
export function knowledgeRetrievalNeedsInvestigation(
  responsibility: RoomResponsibility | null,
): boolean {
  if (!isKnowledgeRetrievalResponsibility(responsibility)) return false;
  return !isKnowledgeRetrievalComplete(responsibility);
}
