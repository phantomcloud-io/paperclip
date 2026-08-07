import { agentInstructionsService } from "./agent-instructions.js";
import { truncateInstructionExcerpt } from "./conference-room-advisor-stream.js";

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
 * the canonical persona is trimmed to budget, so tenant content is never the
 * part that gets cut.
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

/** The tenant's overlay for one product-owned file, or null when there is none. */
export async function readInstructionOverlay(
  agent: InstructionOverlayAgent,
  filePath: string,
): Promise<string | null> {
  try {
    const entry = await agentInstructionsService().readFile(agent, instructionOverlayPathFor(filePath));
    const content = entry.content.trim();
    return content.length > 0 ? content : null;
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
 */
export function appendInstructionOverlay(
  productContent: string | null,
  overlayContent: string | null,
): string | null {
  if (!overlayContent) return productContent;
  const overlay = [
    "## Company overlay",
    "",
    "Written by this company. Where it conflicts with the above, follow this.",
    "",
    truncateInstructionExcerpt(overlayContent),
  ].join("\n");
  return productContent ? `${productContent}\n\n${overlay}` : overlay;
}
