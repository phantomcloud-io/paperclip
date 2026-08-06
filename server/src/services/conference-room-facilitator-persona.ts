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
    return truncateInstructionExcerpt(entry.content);
  } catch (error) {
    logger.warn(
      { agentId: agent.id, companyId: agent.companyId, error },
      "Unable to load facilitator SOUL.md; continuing without agent persona",
    );
    return null;
  }
}
