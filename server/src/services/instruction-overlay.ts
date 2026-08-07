import { agentInstructionsService } from "./agent-instructions.js";
import { truncateInstructionExcerpt } from "./conference-room-advisor-stream.js";
import { logger } from "../middleware/logger.js";

/**
 * The customization overlay: the separate, protected layer that reconciliation
 * never overwrites.
 *
 * Before this existed there was exactly one artifact per instruction file, and
 * it had to be two things at once: the product's shipped identity and the
 * tenant's local copy. That conflation is why the product chose never to
 * refresh a persona at all. Any refresh risked destroying a tenant edit,
 * because nothing on disk distinguished the two.
 *
 * Splitting them is what makes refresh safe permanently:
 *
 *   instructions/SOUL.md            product-owned, a cache of the canonical
 *                                   asset, replaceable
 *   instructions/overlay/SOUL.md    tenant-owned, never written by the product
 *
 * Deliberately small. The overlay needs no new API, no new column and no new
 * permission: `overlay/` sits inside the managed bundle root, so the existing
 * board-actor-only file PUT writes it, the existing bundle listing shows it,
 * and the existing export and import carry it. What it adds is only the two
 * things that make the split real: the manifest ships nothing under `overlay/`,
 * so the classifier can only ever call an overlay file `not_canonical` and the
 * reconcile can therefore never write one; and the overlay is appended AFTER
 * the canonical persona is trimmed to budget, against its OWN budget
 * (INSTRUCTION_OVERLAY_MAX_CHARS), so tenant content is never collateral of the
 * product persona's size and never silently capped by the product persona's
 * constant.
 *
 * Note the evidence this was built on: 117 of 121 materialized files on the
 * reference instance are byte-identical to something the product shipped, so no
 * real customization exists yet. This is the mechanism arriving before anyone
 * depends on it, which is the right order, and is the reason not to build more
 * of it than this.
 *
 * ⚠️ Known gap, not addressed here: `materializeManagedBundle({ replaceExisting:
 * true })` removes the whole managed root, overlay included. Only company
 * import and plugin-managed reset use it, both of which intend to replace the
 * bundle wholesale, and no reconcile path may ever use it.
 */

/** Directory inside the managed bundle root that holds tenant-owned content. */
export const INSTRUCTION_OVERLAY_DIRECTORY = "overlay";

export type InstructionOverlayAgent = {
  id: string;
  companyId: string;
  name: string;
  adapterConfig: unknown;
};

/** Bundle-relative overlay path for a product-owned file, `SOUL.md` -> `overlay/SOUL.md`. */
export function instructionOverlayPathFor(filePath: string): string {
  return `${INSTRUCTION_OVERLAY_DIRECTORY}/${filePath}`;
}

/**
 * Whether a bundle-relative path is tenant-owned overlay content. The reconcile
 * asserts on this before writing, so a future caller cannot reach an overlay
 * file by passing its path where a product-owned file was expected.
 */
export function isInstructionOverlayPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.?\//, "");
  return normalized === INSTRUCTION_OVERLAY_DIRECTORY
    || normalized.startsWith(`${INSTRUCTION_OVERLAY_DIRECTORY}/`);
}

/**
 * Budget for tenant overlay content.
 *
 * Deliberately its own constant, and deliberately NOT
 * ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS. Reusing the advisor default (4,000) is
 * what this constant exists to prevent: it would give the product's own persona
 * 16,000 chars plus a warn on overflow while silently guillotining the layer the
 * founder doctrine names as tenant property, in the very change that establishes
 * it as protected. A company would lose the second half of its customization and
 * nothing anywhere would say so. That is precisely the defect PR #232 existed to
 * remove from the canonical layer.
 *
 * Sized as a customization DELTA rather than a second persona: the canonical
 * layer carries the behavioral constitution and keeps the larger budget, while
 * this layer carries "who Proxy becomes for this company". 8,000 is generous for
 * that (roughly 2,000 tokens, several pages of operating preferences) and still
 * leaves the composed prompt bounded.
 *
 * Independent of FACILITATOR_PERSONA_MAX_CHARS on purpose: the two layers have
 * different owners and different failure modes, so moving one budget must never
 * move the other. Exceeding it is a defect rather than a normal path, so it
 * warns rather than trimming quietly.
 */
export const INSTRUCTION_OVERLAY_MAX_CHARS = 8_000;

/**
 * The tenant's overlay for one product-owned file, or null when there is none.
 *
 * This is the budget point for overlay content: the read is the single place
 * every overlay consumer goes through, and it is the only place with the agent
 * identity needed to report an overflow usefully. Callers receive content that
 * is already within budget, so appendInstructionOverlay stays a pure formatter
 * and cannot double-truncate.
 */
export async function readInstructionOverlay(
  agent: InstructionOverlayAgent,
  filePath: string,
): Promise<string | null> {
  try {
    const entry = await agentInstructionsService().readFile(agent, instructionOverlayPathFor(filePath));
    const content = entry.content.trim();
    if (content.length === 0) return null;
    if (content.length > INSTRUCTION_OVERLAY_MAX_CHARS) {
      // Losing a tenant's own words must never be silent. Same diagnostic shape
      // as the facilitator persona warn so one query finds both layers.
      logger.warn(
        {
          agentId: agent.id,
          companyId: agent.companyId,
          filePath: instructionOverlayPathFor(filePath),
          overlayChars: content.length,
          maxChars: INSTRUCTION_OVERLAY_MAX_CHARS,
        },
        "Tenant instruction overlay exceeds its budget and will be truncated; company customization may be lost",
      );
    }
    return truncateInstructionExcerpt(content, INSTRUCTION_OVERLAY_MAX_CHARS);
  } catch {
    // No overlay is the normal case, and an unreadable one must not break a turn.
    return null;
  }
}

/**
 * Append tenant overlay content to already-composed product content.
 *
 * The order matters twice. The overlay is appended after the product content is
 * trimmed, so a tenant's own words are never the bytes discarded by the
 * canonical file's budget; and it is appended last, so on any conflict the
 * model reads the tenant's instruction most recently.
 *
 * Pure formatter: budgeting and the overflow warn belong to
 * readInstructionOverlay, which is the only supported producer of
 * `overlayContent` and the only one holding the agent identity a warn needs.
 * Truncating again here would cut already-truncated content and emit a second
 * marker.
 */
export function appendInstructionOverlay(
  productContent: string | null,
  overlayContent: string | null,
): string | null {
  if (!overlayContent) return productContent;
  // "follow this over the above" is incoherent when there IS no above: the
  // product persona failed to load and the overlay is all the model has. Say
  // which situation it is in rather than referring to absent content.
  const precedence = productContent
    ? "Written by this company. Where it conflicts with the above, follow this."
    : "Written by this company. The product persona could not be loaded for this turn, so this is the only persona guidance you have.";
  const overlay = [
    "## Company overlay",
    "",
    precedence,
    "",
    overlayContent,
  ].join("\n");
  return productContent ? `${productContent}\n\n${overlay}` : overlay;
}
