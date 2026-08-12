/**
 * Speakable work subjects — dependency-free (imported by both session-open
 * and commitment-briefing; keep it cycle-safe like participle-heuristics).
 *
 * Founder contract (P2b slice 2): a task title is a SUBJECT LABEL, not
 * speech. Proxy names the topic ("the organization view refresh issue"),
 * never recites the stored title verbatim.
 */

const FORBIDDEN_USER_FACING = /\b(paperclip|board|issue)\b/i;

/** Ticket / PR / hash IDs — never lead with these in spoken openings. */
const INTERNAL_ID_TOKEN = /\b(?:[A-Z]{2,12}-\d+|PR\s*#?\d+|#\d+)\b/gi;

const LEAD_ID_CLAUSE =
  /^(?:unblock|fix|close|reopen|ship|complete|resolve)\s+[A-Z]{2,12}-\d+\s*[:\-—–]\s*/i;

const LOOK_INTO_PREFIX =
  /^(?:please\s+)?(?:look(?:ing)?\s+into|investigate|find\s+out(?:\s+about)?)\s+/i;

const OWNERSHIP_TAIL =
  /\b(?:get\s+back\s+to\s+me|(?:don[''’]?t|do\s+not)\s+create)\b[\s\S]*$/i;

export function sanitizeSpeakable(text: string, maxLen = 90): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[?!.]+$/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Strip machinery and lead with meaning.
 * Returns a short human concept phrase, or null if nothing safe remains.
 */
export function formatHumanWorkLabel(raw: string): string | null {
  let cleaned = sanitizeSpeakable(raw, 100);
  cleaned = cleaned.replace(LEAD_ID_CLAUSE, "");
  cleaned = cleaned.replace(INTERNAL_ID_TOKEN, " ");
  cleaned = cleaned.replace(LOOK_INTO_PREFIX, "");
  cleaned = cleaned.replace(OWNERSHIP_TAIL, "");
  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/^[:\-—–,]+\s*|\s*[:\-—–,]+$/g, "")
    .replace(/[.\s]+$/g, "")
    .trim();
  cleaned = cleaned.replace(/^(the|an|a)\s+/i, "").trim();
  if (!cleaned || FORBIDDEN_USER_FACING.test(cleaned)) return null;
  // Reject if still identifier-led or identifier-only (non-global checks — avoid lastIndex bugs)
  if (/^[A-Z]{2,12}-\d+\b/.test(cleaned)) return null;
  if (/\b(?:[A-Z]{2,12}-\d+|PR\s*#?\d+|#\d+)\b/i.test(cleaned)) return null;
  if (cleaned.length < 3) return null;
  return cleaned;
}

/** Prefer a short spoken noun phrase for an in-flight investigation. */
export function formatOpenInvestigationLabel(title: string): string | null {
  const cleaned = formatHumanWorkLabel(title);
  if (!cleaned) return null;
  if (/\binvestigation\b/i.test(cleaned)) return cleaned;
  return `${cleaned} investigation`;
}

/** Speakable open-task meaning — never IDs or system jargon. */
export function formatOpenTaskLabel(title: string): string | null {
  return formatHumanWorkLabel(title);
}

export function asTheWork(label: string): string {
  if (/^(the|an|a)\s+/i.test(label)) return label;
  if (/\b(work|plan|discussion|review|investigation)\b/i.test(label)) {
    return `the ${label}`;
  }
  return `the ${label} work`;
}

/**
 * "why X doesn't/fails to VERB ..." — the commonest delegated-investigation
 * title shape. Compresses to "the X VERB issue" (the founder's own example:
 * "the organization view refresh issue").
 */
const FAILURE_CLAUSE_RE =
  /^why\s+(?:the\s+)?(.{3,60}?)\s+(?:doesn[''’]?t|does\s+not|don[''’]?t|do\s+not|isn[''’]?t|is\s+not|aren[''’]?t|are\s+not|won[''’]?t|will\s+not|can[''’]?t|cannot|fails?\s+to|stops?|never)\s+([a-z][\w-]{2,})/i;

const SUBJECT_MAX = 80;

function clipAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * A short spoken subject for a piece of work. Deterministic and honest:
 * it names the topic, never claims anything about it. Falls back to the
 * identifier when the title cannot be compressed safely — a short precise
 * handle beats a recited paragraph.
 */
export function deriveWorkSubject(
  title: string | null | undefined,
  identifier?: string | null,
): string {
  const base = formatHumanWorkLabel(title ?? "");
  const idFallback = identifier?.trim() ? `the ${identifier.trim()} work` : "the delegated work";
  if (!base) return idFallback;
  const failure = base.match(FAILURE_CLAUSE_RE);
  if (failure) {
    return clipAtWord(`the ${failure[1]!.trim()} ${failure[2]!.trim()} issue`, SUBJECT_MAX);
  }
  const phrase = base.replace(/^(?:why|how|what|whether)\s+/i, "").trim();
  if (!phrase) return idFallback;
  const words = phrase.split(/\s+/);
  if (words.length > 8) return idFallback;
  return clipAtWord(asTheWork(phrase), SUBJECT_MAX);
}
