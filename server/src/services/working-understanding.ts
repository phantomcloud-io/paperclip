/**
 * Working Understanding — the assembler (Phase 1).
 * Doctrine: proxy-mobile docs/PROXY_WORKING_UNDERSTANDING.md
 * Plan:     proxy-mobile docs/plans/2026-08-07-working-understanding-plan.md
 *
 * One call assembles the per-turn context both facilitator call sites used to
 * build inline (the stream route and the advisor-handoff turn), in the same
 * internal order the route ran: the four-way fan-out, then knowledge
 * post-processing with the exact retrieval log line, then persona, person
 * context, and work receipts. Byte-identity with the pre-extraction prompts
 * is pinned by the golden fixtures in
 * __tests__/fixtures/working-understanding-golden-scenarios.ts.
 *
 * Person context enters ONLY via the user-model seam loader
 * (conference-room-user-model-context.js) — the shared S2 derivation and the
 * S5-established fail directions (absence fails open observably; presence
 * fails closed) are consumed, never reimplemented. The act-on-behalf compile
 * boundary goes through resolveFacilitatorActOnBehalfForCompile exactly as
 * the route did; handoff turns pass actOnBehalfEnabled: false, which the
 * resolver maps to a non-compiling boundary the same way the literal false
 * did.
 *
 * Errors rethrow: a company/knowledge/project loader failure fails the turn
 * before SSE, exactly as the inline fan-out did. The seam loader keeps its
 * own internal fail-open. No-refetch rule: downstream turn code reads this
 * bundle (adequacy, query, result, turn home) and never re-calls a loader.
 */
import type { Db } from "@paperclipai/db";
import { companyStateService } from "./company-state.js";
import {
  assessKnowledgeAdequacy,
  buildFacilitatorKnowledgeQuery,
  formatFacilitatorKnowledgeMarkdown,
  hashKnowledgeQuery,
  retrieveFacilitatorKnowledge,
} from "./conference-room-knowledge-context.js";
import {
  composeFacilitatorPersona,
  type FacilitatorPersonaAgent,
} from "./conference-room-facilitator-persona.js";
import { resolveFacilitatorMentionedSkillsMarkdown } from "./conference-room-facilitator-skills.js";
import type { FacilitatorPromptOptions } from "./conference-room-facilitator-stream.js";
import {
  deriveFacilitatorRoomKind,
  loadUserModelMarkdownForFacilitatorTurn,
  resolveFacilitatorActOnBehalfForCompile,
} from "./conference-room-user-model-context.js";
import {
  collectWorkReceiptsFromMessages,
  formatWorkReceiptsForPrompt,
} from "./conference-room-work-receipts.js";
import { preferProjectMatchedKnowledge } from "./investigation-retrieval.js";
import { loadFacilitatorProjectPromptBlocks } from "./project-memory.js";
import { logger } from "../middleware/logger.js";
import type { WorkingUnderstandingBundle } from "./working-understanding-bundle.js";

export type AssembleWorkingUnderstandingInput = {
  surface: "facilitator_stream" | "advisor_handoff";
  companyId: string;
  roomId: string;
  roomTitle: string;
  roomProjectId: string | null;
  roomMetadata: Record<string, unknown> | null;
  /** Knowledge-query basis: the user turn body (stream) or the advisor trigger body (handoff). */
  knowledgeUtterance: string;
  /** @skill-mention basis; omit on surfaces that skip skills (advisor handoff). */
  skillsUtterance?: string;
  /** Subject of the turn — the acting board user. */
  actorUserId: string;
  ceoAgentRow: FacilitatorPersonaAgent | null;
  /** The route's capability flag; handoff turns pass false. */
  actOnBehalfEnabled: boolean;
  historyMetadata: ReadonlyArray<{ metadata: Record<string, unknown> | null }>;
};

export async function assembleWorkingUnderstanding(
  db: Db,
  input: AssembleWorkingUnderstandingInput,
): Promise<WorkingUnderstandingBundle> {
  const knowledgeQuery = buildFacilitatorKnowledgeQuery(input.knowledgeUtterance, input.roomTitle);
  const [companyState, knowledgeResultRaw, mentionedSkillsMarkdown, projectPromptBlocks] =
    await Promise.all([
      companyStateService(db).snapshotWithMarkdown(input.companyId),
      retrieveFacilitatorKnowledge(db, input.companyId, knowledgeQuery),
      input.skillsUtterance === undefined
        ? Promise.resolve(undefined)
        : resolveFacilitatorMentionedSkillsMarkdown(db, input.companyId, input.skillsUtterance),
      loadFacilitatorProjectPromptBlocks(db, {
        companyId: input.companyId,
        roomMetadata: input.roomMetadata,
        roomProjectId: input.roomProjectId,
      }),
    ]);
  const knowledgeResult = preferProjectMatchedKnowledge(
    knowledgeResultRaw,
    projectPromptBlocks.turnHome?.projectName,
  );
  const adequacy = assessKnowledgeAdequacy(knowledgeResult);
  if (knowledgeQuery.trim()) {
    logger.info(
      {
        companyId: input.companyId,
        roomId: input.roomId,
        queryHash: hashKnowledgeQuery(knowledgeQuery),
        chunkIds: knowledgeResult?.citations.map((item) => item.chunkId) ?? [],
        indexVersion: knowledgeResult?.indexVersion ?? null,
        chunkCount: knowledgeResult?.chunks.length ?? 0,
        adequate: adequacy.adequate,
        topScore: adequacy.topScore,
        turnHomeProjectId: projectPromptBlocks.turnHome?.projectId ?? null,
        turnHomeSource: projectPromptBlocks.turnHome?.source ?? null,
      },
      "conference room CEO knowledge retrieval",
    );
  }
  const knowledgeMarkdown = formatFacilitatorKnowledgeMarkdown(knowledgeResult, knowledgeQuery);

  const instructionExcerpt = await composeFacilitatorPersona(input.ceoAgentRow);

  const roomKind = await deriveFacilitatorRoomKind(db, {
    companyId: input.companyId,
    roomProjectId: input.roomProjectId,
    actorUserId: input.actorUserId,
  });
  const userModelMarkdown = await loadUserModelMarkdownForFacilitatorTurn(db, {
    companyId: input.companyId,
    roomId: input.roomId,
    userId: input.actorUserId,
    roomKind,
    actOnBehalf: resolveFacilitatorActOnBehalfForCompile({
      roomKind,
      actOnBehalfEnabled: input.actOnBehalfEnabled,
    }),
  });

  const workReceiptsMarkdown = formatWorkReceiptsForPrompt(
    collectWorkReceiptsFromMessages(input.historyMetadata),
  );

  return {
    surface: input.surface,
    companyId: input.companyId,
    roomId: input.roomId,
    assembledAt: new Date().toISOString(),
    company: {
      status: companyState.markdown.trim() ? "loaded" : "empty",
      snapshot: companyState.snapshot,
      markdown: companyState.markdown,
    },
    knowledge: {
      status: (knowledgeResult?.chunks.length ?? 0) > 0 ? "loaded" : "empty",
      query: knowledgeQuery,
      result: knowledgeResult,
      adequacy,
      markdown: knowledgeMarkdown,
    },
    project: {
      status: projectPromptBlocks.turnHome ? "loaded" : "empty",
      turnHome: projectPromptBlocks.turnHome,
      workingContextMarkdown: projectPromptBlocks.workingContextMarkdown,
      projectMemoryMarkdown: projectPromptBlocks.projectMemoryMarkdown,
    },
    person:
      userModelMarkdown === undefined
        ? { status: "empty" }
        : { status: "loaded", markdown: userModelMarkdown },
    persona: {
      status: instructionExcerpt?.trim() ? "loaded" : "empty",
      instructionExcerpt,
    },
    skills:
      input.skillsUtterance === undefined
        ? { status: "skipped" }
        : {
            status: mentionedSkillsMarkdown?.trim() ? "loaded" : "empty",
            markdown: mentionedSkillsMarkdown,
          },
    workReceipts: {
      status: workReceiptsMarkdown.trim() ? "loaded" : "empty",
      markdown: workReceiptsMarkdown,
    },
  };
}

/**
 * Map the bundle to buildFacilitatorSystemPrompt inputs with the exact bytes
 * the inline call sites passed: raw markdown strings verbatim, empty work
 * receipts collapsing to undefined, skills undefined when the surface skips
 * them, persona null when absent.
 */
export function buildFacilitatorPromptInputsFromBundle(bundle: WorkingUnderstandingBundle): {
  companyStateMarkdown: string | undefined;
  knowledgeMarkdown: string | undefined;
  promptOptions: Pick<
    FacilitatorPromptOptions,
    | "mentionedSkillsMarkdown"
    | "workingContextMarkdown"
    | "projectMemoryMarkdown"
    | "userModelMarkdown"
    | "instructionExcerpt"
    | "recentWorkReceiptsMarkdown"
  >;
} {
  return {
    companyStateMarkdown: bundle.company.markdown,
    knowledgeMarkdown: bundle.knowledge.markdown,
    promptOptions: {
      mentionedSkillsMarkdown:
        bundle.skills.status === "skipped" ? undefined : bundle.skills.markdown,
      workingContextMarkdown: bundle.project.workingContextMarkdown,
      projectMemoryMarkdown: bundle.project.projectMemoryMarkdown,
      userModelMarkdown: bundle.person.markdown,
      instructionExcerpt: bundle.persona.instructionExcerpt ?? null,
      recentWorkReceiptsMarkdown: bundle.workReceipts.markdown || undefined,
    },
  };
}
