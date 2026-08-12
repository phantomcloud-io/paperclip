/**
 * Natural work references — "What happened to that organization view issue?"
 *
 * The founder names work the way people name work: in English, by topic or by
 * whoever was doing it. Almost never by identifier. Before this module, those
 * turns fell through to the model, which then narrated whatever it liked —
 * and the receipts-or-silence gate, being IDENTIFIER-keyed, could not bind an
 * English reference and so could only observe the fabrication go out.
 *
 * ── THE DOCTRINE THIS IMPLEMENTS ──────────────────────────────────────────
 *   Resolution can be probabilistic; OPERATIONAL FACTS CANNOT BE.
 *
 * So this module does exactly ONE job: turn a fuzzy REFERENT into a durable
 * work item, or refuse to. It answers nothing. Once a target is selected the
 * caller hands it to the existing briefing machinery, which reports only what
 * the CommitmentRecord's receipts prove. Nothing here reads or speaks a
 * status, an assignee, or a completion.
 *
 * ── WHY THIS SHAPE, AND NOT THE OBVIOUS ONE ───────────────────────────────
 * The obvious approach — scan PROXY'S REPLY for bench names and title words,
 * and enforce when one appears — was built on the held branch
 * `fix/gate-work-referent` and rejected on measurement. Its own honesty-debt
 * commit records the verdict: discussing a bench member by full name is the
 * conference room's CORE use case, so "Sophia Garcia raised a good point about
 * pricing — I'll take care of it." was destroyed; and an earlier cut that
 * matched any single name token destroyed 14 of 21 ordinary sentences
 * ("I'll follow up with Michael on the term sheet.", "Revenue rose last
 * quarter."). That branch's own conclusion was that the discriminator has to
 * come from DURABLE ROOM STATE, not from the sentence. This module is that
 * conclusion implemented.
 *
 * The key inversion: the referent is resolved from the FOUNDER'S UTTERANCE
 * against DURABLE ROWS — never from Proxy's word choice. An ordinary strategy
 * turn resolves no referent no matter what Proxy says back, so ordinary
 * conversation cannot be collateral damage. What arms enforcement is a real
 * durable work item the founder actually asked about.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, commitmentRecords, issues, type Db } from "@paperclipai/db";
import type { BriefingQuestionTarget } from "./commitment-briefing-answer.js";

/**
 * A reference-bearing QUESTION ABOUT EXISTING WORK. Precision doctrine, same
 * as the sibling deterministic classes: a false positive hijacks the turn and
 * arms enforcement, so recall misses are the acceptable side.
 *
 * Each anchor binds the referent as a grammatical OBJECT — after "happened
 * to/with", after "status/update/progress of|on|for|with", after "stand
 * with". Bare juxtaposition never qualifies. Voice emits no "?", so no
 * pattern may depend on one.
 *
 * The capture group is the REFERENT PHRASE; everything downstream works on
 * that, never on the whole utterance. That containment is what stops
 * "How should we think about our priorities this quarter?" from ever
 * producing a referent.
 */
const NATURAL_REFERENCE_ANCHORS: readonly RegExp[] = [
  // "what happened to X", "whatever happened with X"
  /(?:what|whatever)(?:'s|’s| is| was| has)?\s+happened\s+(?:to|with|on)\s+(.+)$/i,
  // "what's the status|result|outcome|update|latest|progress|news of|on|for|with|about X"
  /what(?:'s|’s| is| was)?\s+the\s+(?:status|result|outcome|update|latest|progress|news)\s+(?:of|on|for|with|about)\s+(.+)$/i,
  // "where do things stand with X"
  /where\s+do(?:es)?\s+(?:we|things|it)\s+stand(?:s)?\s+(?:with|on)\s+(.+)$/i,
  // "what's up with X"
  /what(?:'s|’s| is)?\s+up\s+with\s+(.+)$/i,
  // "give me an update on X" / "tell me about X"
  /(?:give\s+me\s+(?:an?\s+)?(?:update|status)\s+(?:of|on|for)|tell\s+me\s+about)\s+(.+)$/i,
  // "how is X going|coming along|doing|progressing" — the progress verb is
  // REQUIRED, so comparison/causation/process "how" questions never qualify.
  /how(?:'s|’s| is| are| did)\s+(.+?)\s+(?:going|coming\s+along|coming|doing|progressing|go)\b/i,
];

/**
 * Tokens that carry no referential weight. Generic work nouns are here on
 * purpose: "the task", "that issue", "the thing" must never resolve BY
 * THEMSELVES, or every question would name every work item. A real title
 * still matches through its distinctive words.
 */
const REFERENT_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "that", "this", "those", "these", "a", "an", "our", "my", "your",
  "his", "her", "their", "its", "it", "one", "ones", "thing", "things",
  "stuff", "task", "tasks", "ticket", "tickets", "issue", "issues", "work",
  "working", "worked", "job", "jobs", "item", "items", "card", "cards",
  "piece", "bit", "was", "were", "is", "are", "been", "being", "be", "has",
  "have", "had", "did", "does", "do", "on", "in", "at", "of", "for", "with",
  "from", "to", "and", "or", "but", "about", "into", "over", "under", "up",
  "down", "out", "off", "again", "still", "just", "now", "then", "there",
  "here", "who", "whom", "whose", "which", "what", "when", "where", "why",
  "how", "we", "us", "you", "they", "them", "he", "she", "i", "me",
  "so", "as", "by", "if", "not", "no", "any", "some", "all", "more", "most",
  "other", "another", "same", "very", "much", "many", "lot", "lots",
]);

/**
 * Work nouns that may appear INSIDE a title but can never be the whole basis
 * of a match. "investigation", "review", "fix" are what half the board is
 * called; matching on them alone would resolve an arbitrary row.
 */
const GENERIC_WORK_NOUNS: ReadonlySet<string> = new Set([
  "investigation", "investigations", "review", "reviews", "fix", "fixes",
  "update", "updates", "change", "changes", "project", "projects", "run",
  "runs", "rerun", "reruns", "bug", "bugs", "feature", "features", "story",
  "stories", "epic", "epics", "spike", "chore", "cleanup", "followup",
]);

/**
 * Unicode-aware tokenization. The held branch used `[a-z][a-z0-9]{2,}`, which
 * its own review measured as a FAIRNESS DEFECT, not merely a coverage gap: a
 * company whose bench is Chinese-, Korean- or Vietnamese-named ("张伟",
 * "Li Wu", "Ng Wei") got ZERO protection from the worker leg, while an
 * Anglo-named bench got full protection. Letters and numbers in ANY script
 * tokenize here, and the 2-character floor admits the CJK and short-surname
 * shapes that a 3-character floor structurally excluded.
 */
function tokenize(value: string): string[] {
  return (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (token) => token.length >= 2 && !REFERENT_STOPWORDS.has(token),
  );
}

/** Splits CamelCase so a roster row minted "ShirleyNguyen" tokenizes the same
 * as the "Shirley Nguyen" a founder speaks. */
function splitCamelCase(value: string): string {
  return value.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2");
}

/**
 * Does the referent phrase ATTRIBUTE the work to a person? "the thing Shirley
 * was working on", "what Shirley was doing", "Shirley's task".
 *
 * This gate is the whole reason the worker leg is safe. Without it, a bench
 * member named "SarahAustin" would make "What's the status of the Austin
 * office move?" resolve to Sarah's task — precisely the over-fire family that
 * sank the held branch. A bare name inside a work-attribution construction is
 * unambiguously a reference to that person's WORK; a bare name anywhere else
 * is a person being talked about, and is ignored.
 */
const WORK_ATTRIBUTION_RE =
  /\b(?:was|were|is|are|has been|have been|been)\s+(?:\p{L}+\s+){0,2}(?:working|looking|doing|investigating|handling|running|driving|owning)\b|\p{L}['’]s\b/iu;

export interface WorkReferentCandidate {
  issueId: string;
  identifier: string | null;
  title: string;
  score: number;
  /** Which legs contributed, for the receipt. Never spoken. */
  matchedVia: readonly ("title" | "worker")[];
}

export type WorkReferentResolution =
  /** Exactly one durable work item is the best reading of the referent. */
  | { kind: "resolved"; target: BriefingQuestionTarget; candidate: WorkReferentCandidate }
  /** Two or more real durable items tie. Fail closed: ONE question, no action. */
  | { kind: "ambiguous"; candidates: readonly WorkReferentCandidate[] };

/** How much of the board is "salient". Bounded so the scan stays O(1)-ish and
 * so ancient work cannot be resurrected by a passing phrase. */
const SALIENT_LIMIT = 50;

/** A referent must earn at least this much to name durable work at all. One
 * shared word is a topic, not a reference. */
const MIN_SCORE = 2;

/** Extract the referent phrase from a natural-reference question, or null. */
export function extractReferentPhrase(body: string): string | null {
  const trimmed = body.trim();
  // Voice utterances are short; a long paragraph that happens to contain
  // "what happened to" is not a status question about durable work.
  if (!trimmed || trimmed.length > 160) return null;
  for (const anchor of NATURAL_REFERENCE_ANCHORS) {
    const match = anchor.exec(trimmed);
    const phrase = match?.[1]?.trim().replace(/[.?!,;]+$/g, "");
    if (phrase) return phrase;
  }
  return null;
}

/**
 * Resolve a natural-language work reference against the company's SALIENT
 * WORK SET — real issue rows, read fresh from the store.
 *
 * Returns null when the utterance is not a natural-reference question, or
 * when nothing durable is a plausible reading of it. Null is the honest
 * outcome: it means Proxy has NOT selected a work item, so the caller must
 * neither answer about one nor invent one. It also, deliberately, leaves the
 * turn OUTSIDE the enforcement envelope — a founder asking "what's the status
 * of the fundraise?" is not asking about the board, and must not have their
 * conversation gated because a noun phrase failed to match.
 *
 * Reads only. Mutates nothing, dispatches nothing, speaks nothing.
 */
export async function resolveNaturalWorkReference(
  db: Db,
  input: { companyId: string; body: string },
): Promise<WorkReferentResolution | null> {
  const phrase = extractReferentPhrase(input.body);
  if (!phrase) return null;

  const referentTokens = new Set(tokenize(phrase));
  if (referentTokens.size === 0) return null;
  const attributesWork = WORK_ATTRIBUTION_RE.test(phrase);

  // ── THE SALIENT WORK SET: durable rows, most recently touched first. ──
  const salient = await db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(eq(issues.companyId, input.companyId))
    .orderBy(desc(issues.updatedAt))
    .limit(SALIENT_LIMIT);
  if (salient.length === 0) return null;

  // Durable executor lineage: after a run finishes, the issue's assignee often
  // ping-pongs back to the founder while the CommitmentRecord keeps the worker
  // who actually did it. "The thing Shirley was working on" must still find it.
  const issueIds = salient.map((row) => row.id);
  const executorByIssue = new Map<string, string>();
  if (attributesWork) {
    const records = await db
      .select({
        issueId: commitmentRecords.issueId,
        executorAgentId: commitmentRecords.executorAgentId,
      })
      .from(commitmentRecords)
      .where(
        and(
          eq(commitmentRecords.companyId, input.companyId),
          inArray(commitmentRecords.issueId, issueIds),
        ),
      );
    for (const record of records) {
      if (record.issueId && record.executorAgentId) {
        executorByIssue.set(record.issueId, record.executorAgentId);
      }
    }
  }

  // Bench names, only when the phrase actually attributes work to someone.
  const nameTokensByAgent = new Map<string, string[]>();
  if (attributesWork) {
    const bench = await db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(eq(agents.companyId, input.companyId));
    for (const agent of bench) {
      if (!agent.name) continue;
      nameTokensByAgent.set(agent.id, tokenize(splitCamelCase(agent.name)));
    }
  }

  const scored: WorkReferentCandidate[] = [];
  for (const row of salient) {
    const matchedVia: ("title" | "worker")[] = [];
    let score = 0;

    // ── TITLE LEG. Distinctive words of the title that the founder actually
    // said. Generic work nouns count toward nothing on their own.
    const titleTokens = new Set(tokenize(row.title ?? ""));
    const sharedTitleTokens = [...referentTokens].filter((token) => titleTokens.has(token));
    const distinctiveShared = sharedTitleTokens.filter((token) => !GENERIC_WORK_NOUNS.has(token));
    if (distinctiveShared.length >= 2) {
      score += distinctiveShared.length;
      matchedVia.push("title");
    }

    // ── WORKER LEG, gated by the work-attribution construction above.
    if (attributesWork) {
      const workerAgentId = row.assigneeAgentId ?? executorByIssue.get(row.id) ?? null;
      const workerTokens = workerAgentId ? (nameTokensByAgent.get(workerAgentId) ?? []) : [];
      if (workerTokens.length > 0 && workerTokens.some((token) => referentTokens.has(token))) {
        score += 2;
        matchedVia.push("worker");
      }
    }

    if (score >= MIN_SCORE && matchedVia.length > 0) {
      scored.push({
        issueId: row.id,
        identifier: row.identifier,
        title: row.title ?? "",
        score,
        matchedVia,
      });
    }
  }

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  const tied = scored.filter((candidate) => candidate.score === best.score);
  if (tied.length > 1) {
    // FAIL CLOSED. Two real durable items are equally good readings of what
    // the founder said; picking one would be the model owning operational
    // truth. The caller asks exactly one question and mutates nothing.
    return { kind: "ambiguous", candidates: tied };
  }
  return {
    kind: "resolved",
    candidate: best,
    target: {
      issueId: best.issueId,
      identifier: best.identifier,
      title: best.title,
      greetingMessageId: null,
    },
  };
}

/**
 * MENTION MODE — the founder referenced durable work without asking a
 * question. "The organization view refresh has been dragging on."
 *
 * There is no question to answer here and nothing to select, so this returns
 * only what the receipts-or-silence gate needs: proof that THIS TURN is about a
 * durable work item. It is what makes the enforcement envelope genuinely
 * referent-keyed rather than identifier-keyed — without it the widened signal
 * would be unreachable, because every anchored reference is already answered
 * deterministically and therefore never reaches the gate at all.
 *
 * Two deliberate narrowings versus the anchored resolver, both aimed squarely
 * at the over-fire that sank the held branch:
 *
 *   1. NO WORKER LEG. Names are the single most collision-prone signal in this
 *      domain — a founder talks about investors, customers, lawyers and
 *      candidates constantly, and the earlier attempt measured 14 of 21
 *      ordinary sentences destroyed by name matching alone. Outside an
 *      explicit work-attribution question, a name means nothing here.
 *   2. TITLE WORDS ONLY, and at least two DISTINCTIVE ones. Sharing a topic
 *      with a work item is not naming it; the founder has to have used the
 *      words the work is actually called by.
 *
 * Arming the envelope is all this can do. It selects no target, answers
 * nothing, mutates nothing, and dispatches nothing.
 */
export async function resolveWorkReferentMention(
  db: Db,
  input: { companyId: string; body: string },
): Promise<{ issueId: string; identifier: string | null; title: string } | null> {
  const trimmed = input.body.trim();
  // A long paragraph accumulates vocabulary by chance; a spoken reference to a
  // task does not need 240 characters.
  if (!trimmed || trimmed.length > 240) return null;
  const spokenTokens = new Set(tokenize(trimmed));
  if (spokenTokens.size === 0) return null;

  const salient = await db
    .select({ id: issues.id, identifier: issues.identifier, title: issues.title })
    .from(issues)
    .where(eq(issues.companyId, input.companyId))
    .orderBy(desc(issues.updatedAt))
    .limit(SALIENT_LIMIT);

  let best: { issueId: string; identifier: string | null; title: string; score: number } | null =
    null;
  for (const row of salient) {
    const titleTokens = new Set(tokenize(row.title ?? ""));
    const shared = [...spokenTokens].filter(
      (token) => titleTokens.has(token) && !GENERIC_WORK_NOUNS.has(token),
    );
    if (shared.length < 2) continue;
    if (!best || shared.length > best.score) {
      best = {
        issueId: row.id,
        identifier: row.identifier,
        title: row.title ?? "",
        score: shared.length,
      };
    }
  }
  if (!best) return null;
  return { issueId: best.issueId, identifier: best.identifier, title: best.title };
}
