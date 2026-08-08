/**
 * Working Understanding — shared shapes for the orchestration seam.
 * Doctrine: proxy-mobile docs/PROXY_WORKING_UNDERSTANDING.md
 * Plan:     proxy-mobile docs/plans/2026-08-07-working-understanding-plan.md
 *
 * The bundle is the typed result of assembling the per-turn context that
 * already exists (company state, knowledge, project focus, person context via
 * the user-model seam, persona, skills, work receipts). Phase 1 adds
 * assembleWorkingUnderstanding() in working-understanding.ts, which absorbs
 * the duplicated inline fan-out in the facilitator stream route and the
 * advisor-handoff turn. This module deliberately ships first so the
 * sufficiency verdict and its tests can land in parallel with the user-model
 * merge batch without touching either hot call site.
 *
 * Person-context invariant (S6): person context enters the bundle ONLY as the
 * user-model seam's rendered output (loadUserModelMarkdownForFacilitatorTurn).
 * Nothing in this module — and nothing in any future assembler — reads
 * user_model_items or calls selectRelevantInsights directly. The
 * understanding receipt carries a status for the person source, never content
 * and never insight ids; the seam persists its own Person-Private receipt.
 */
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";
import type { CompanyStateSnapshot } from "./company-state.js";
import type { KnowledgeAdequacy } from "./conference-room-knowledge-context.js";
import type { TurnHomeProject, TurnHomeProjectSource } from "./project-memory.js";

/** Surfaces the assembler serves. session_open and dispatch arrive in Phase 3. */
export type WorkingUnderstandingSurface =
  | "facilitator_stream"
  | "advisor_handoff"
  | "session_open"
  | "dispatch";

/**
 * "error" is reserved, not produced: Phase 1 preserves today's behavior where
 * a company/knowledge loader failure rejects the whole request. Introducing
 * per-source fail-open is a deliberate later decision, not a refactor side
 * effect.
 */
export type WorkingUnderstandingSourceStatus = "loaded" | "empty" | "skipped";

export type WorkingUnderstandingBundle = {
  surface: WorkingUnderstandingSurface;
  companyId: string;
  roomId: string;
  /** Stamped by the assembler at fan-out completion (ISO 8601). */
  assembledAt: string;
  company: {
    status: WorkingUnderstandingSourceStatus;
    /** Structured snapshot rides along so the verdict never parses markdown. */
    snapshot?: CompanyStateSnapshot;
    markdown?: string;
  };
  knowledge: {
    status: WorkingUnderstandingSourceStatus;
    query: string;
    result?: CompanyKnowledgeRetrieveResult | null;
    adequacy: KnowledgeAdequacy;
    markdown?: string;
  };
  project: {
    status: WorkingUnderstandingSourceStatus;
    turnHome: TurnHomeProject | null;
    workingContextMarkdown?: string;
    projectMemoryMarkdown?: string;
  };
  /**
   * Rendered output of the user-model seam, or absent. "skipped" means the
   * surface deliberately compiles no person context (multi-human, dispatch
   * pre-S5); "empty" means the seam was consulted and returned nothing
   * (empty model, boundary omission, or observable store failure — the seam
   * logs which).
   */
  person: {
    status: WorkingUnderstandingSourceStatus;
    markdown?: string;
  };
  persona: {
    status: WorkingUnderstandingSourceStatus;
    instructionExcerpt?: string | null;
  };
  skills: {
    status: WorkingUnderstandingSourceStatus;
    markdown?: string;
  };
  workReceipts: {
    status: WorkingUnderstandingSourceStatus;
    markdown?: string;
  };
};

export type WorkingUnderstandingSourceKey =
  | "company"
  | "knowledge"
  | "project"
  | "person"
  | "persona"
  | "skills"
  | "workReceipts";

export type UnderstandingVerdict = "proceed" | "ask_targeted" | "scoping_conversation";

/** Status-only view of the person source — never content, never ids. */
export type PersonContextSignal = "present" | "empty" | "withheld";

export type UnderstandingSufficiency = {
  verdict: UnderstandingVerdict;
  /** The one-ask ceiling, computed in one place. 0 = no steering ask this turn. */
  askBudget: 0 | 1;
  signals: {
    knowledge: KnowledgeAdequacy;
    /** Null when no structured snapshot rode along — depth is then unknown, never assumed cold. */
    companyDepth: {
      goals: number;
      activeIssues: number;
      agents: number;
      integrations: number;
    } | null;
    projectFocus: TurnHomeProjectSource | "none";
    personContext: PersonContextSignal;
    intent: { investigation: boolean; produce: boolean };
    /**
     * Reserved slot, not dead code: a future server-side port of the mobile
     * capability-gap preflight reports here as a sub-signal of this one
     * verdict — never as a fourth parallel gate.
     */
    capability: { status: "not_evaluated" };
  };
  /** Stable reason codes for receipts/logs — never free prose. */
  reasons: string[];
};

export function derivePersonContextSignal(
  person: WorkingUnderstandingBundle["person"],
): PersonContextSignal {
  if (person.status === "skipped") return "withheld";
  if (person.status === "loaded" && person.markdown?.trim()) return "present";
  return "empty";
}

export type UnderstandingReceipt = {
  surface: WorkingUnderstandingSurface;
  companyId: string;
  roomId: string;
  assembledAt: string;
  verdict: UnderstandingVerdict;
  askBudget: 0 | 1;
  reasons: string[];
  sources: Record<WorkingUnderstandingSourceKey, WorkingUnderstandingSourceStatus>;
  /** Adequacy numbers only — chunk paths/ids stay in the knowledge receipt. */
  knowledge: KnowledgeAdequacy;
  projectFocus: TurnHomeProjectSource | "none";
  /** Person source as a status signal ONLY. Insight ids and statements live in
   * the seam's own Person-Private receipt, never here: this receipt is stored
   * in company-visible message metadata. */
  personContext: PersonContextSignal;
};

/**
 * Build the per-turn understanding receipt, stored beside the knowledge
 * receipt in assistant-message metadata. Deliberately copies nothing from
 * person.markdown, knowledge chunk text, or any other source content.
 */
export function buildUnderstandingReceipt(
  bundle: WorkingUnderstandingBundle,
  sufficiency: UnderstandingSufficiency,
): UnderstandingReceipt {
  return {
    surface: bundle.surface,
    companyId: bundle.companyId,
    roomId: bundle.roomId,
    assembledAt: bundle.assembledAt,
    verdict: sufficiency.verdict,
    askBudget: sufficiency.askBudget,
    reasons: [...sufficiency.reasons],
    sources: {
      company: bundle.company.status,
      knowledge: bundle.knowledge.status,
      project: bundle.project.status,
      person: bundle.person.status,
      persona: bundle.persona.status,
      skills: bundle.skills.status,
      workReceipts: bundle.workReceipts.status,
    },
    knowledge: { ...bundle.knowledge.adequacy },
    projectFocus: sufficiency.signals.projectFocus,
    personContext: sufficiency.signals.personContext,
  };
}
