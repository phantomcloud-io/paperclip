/**
 * Shared facilitator persona composition for live chat.
 *
 * Live chat intentionally consumes the conversational persona (SOUL.md), not
 * the entry file (AGENTS.md, background-task operating instructions). Both
 * facilitator turn paths (the stream route and the advisor-handoff turn) used
 * to duplicate this read inline; if persona composition expands later (Company
 * Supplement, Playbooks), THIS is the composition point.
 */
import { agentInstructionsService } from "./agent-instructions.js";
import { truncateInstructionExcerpt } from "./conference-room-advisor-stream.js";
import { appendInstructionOverlay, readInstructionOverlay } from "./instruction-overlay.js";

/**
 * Budget for the facilitator persona (Proxy's SOUL.md).
 *
 * Deliberately NOT the advisor budget. Proxy's persona is the product's primary
 * identity layer, not a supporting character's excerpt. Borrowing
 * ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS (4,000) would silently discard 68% of
 * the 12,541 char shipped persona, cutting Voice and Tone, Taste, Success, Cold
 * start and Capability enable vs org expansion.
 *
 * Scope, stated precisely because an earlier draft of this comment overclaimed:
 * conduct rules are NOT lost to this truncation. loadProxyOperatingPrinciplesForFacilitator()
 * is injected into every facilitator prompt unconditionally and is never
 * truncated, and it already carries Quiet competence, Mid-meeting conduct,
 * Boundaries and the single-ask rule. What truncation drops is SOUL's identity
 * layer plus its duplicate copy of that conduct text.
 *
 * Sized with headroom over the shipped asset; exceeding it is a defect, not a
 * normal path, so it warns rather than trimming quietly. Note the runtime input
 * is the per-agent materialized bundle, not this repo's asset, so this budget
 * binds whatever a tenant's SOUL.md actually is.
 *
 * This budget governs the PRODUCT-owned persona only. The tenant overlay is
 * appended after it, deliberately outside it: see appendInstructionOverlay.
 */
export const FACILITATOR_PERSONA_MAX_CHARS = 16_000;
import { logger } from "../middleware/logger.js";

export type FacilitatorPersonaAgent = {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: unknown;
};

/**
 * Read and truncate the facilitator agent's SOUL.md. Returns null when the
 * agent row is absent or the persona file cannot be read: chat must not break
 * if the persona file is missing, but this must not fail silently either. The
 * acceptance bar for the original change was "the facilitator's SOUL.md
 * reached the prompt," not just "chat still works."
 */
export async function composeFacilitatorPersona(
  agent: FacilitatorPersonaAgent | null,
): Promise<string | null> {
  if (!agent) return null;
  // Tenant overlay content is read whether or not the product-owned file loads,
  // and is appended to the OUTPUT of the persona budget, so the company's own
  // words are never the bytes discarded by that budget. Absent for every agent
  // that has not written one, which today is all of them.
  const overlay = await readInstructionOverlay(agent, "SOUL.md");
  try {
    const instructions = agentInstructionsService();
    const entry = await instructions.readFile(agent, "SOUL.md");
    const content = entry.content.trim();
    if (content.length > FACILITATOR_PERSONA_MAX_CHARS) {
      logger.warn(
        {
          agentId: agent.id,
          companyId: agent.companyId,
          personaChars: content.length,
          maxChars: FACILITATOR_PERSONA_MAX_CHARS,
        },
        "Facilitator persona exceeds its budget and will be truncated; behavioral doctrine may be lost",
      );
    }
    return appendInstructionOverlay(
      truncateInstructionExcerpt(content, FACILITATOR_PERSONA_MAX_CHARS),
      overlay,
    );
  } catch (error) {
    logger.warn(
      { agentId: agent.id, companyId: agent.companyId, error },
      "Unable to load facilitator SOUL.md; continuing without agent persona",
    );
    return appendInstructionOverlay(null, overlay);
  }
}
