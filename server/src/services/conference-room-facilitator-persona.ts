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

/**
 * Budget for the facilitator persona (Proxy's SOUL.md).
 *
 * Deliberately NOT the advisor budget. Proxy's persona is the product's primary
 * behavioral doctrine, not a supporting character's excerpt: Voice and Tone,
 * Taste, Boundaries, Quiet competence and Mid-meeting conduct all live in its
 * back half. Borrowing ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS (4,000) silently
 * discarded 68% of a 12,540 char persona, so none of the conduct rules ever
 * reached the model. Sized with headroom over the shipped persona; exceeding it
 * is a defect, not a normal path, so it warns rather than trimming quietly.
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
    return truncateInstructionExcerpt(content, FACILITATOR_PERSONA_MAX_CHARS);
  } catch (error) {
    logger.warn(
      { agentId: agent.id, companyId: agent.companyId, error },
      "Unable to load facilitator SOUL.md; continuing without agent persona",
    );
    return null;
  }
}
