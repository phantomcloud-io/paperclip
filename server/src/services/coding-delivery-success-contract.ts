/**
 * Server wire for the coding delivery success contract.
 * Pure text lives in @paperclipai/shared; this applies it to run-task context
 * after RepositoryDeliverySpec attach (heartbeat dispatch).
 */

import {
  appendCodingDeliverySuccessContract,
  taskMarkdownIncludesCodingDeliverySuccessContract,
} from "@paperclipai/shared";
import { readAttachedRepositoryDeliverySpec } from "./phantom-run-metadata.js";

export {
  CODING_DELIVERY_SUCCESS_CONTRACT_MARKER,
  CODING_DELIVERY_SUCCESS_CONTRACT_REQUIRED_SNIPPETS,
  appendCodingDeliverySuccessContract,
  buildCodingDeliverySuccessContractMarkdown,
  taskMarkdownIncludesCodingDeliverySuccessContract,
} from "@paperclipai/shared";

/**
 * When a RepositoryDeliverySpec is on the context bag, ensure paperclipTaskMarkdown
 * carries the coding delivery success recipe. No-op when delivery is not attached
 * (non-repo runs must not get a remote-publish directive).
 */
export function applyCodingDeliverySuccessContractToRunContext(
  context: Record<string, unknown>,
): void {
  if (!readAttachedRepositoryDeliverySpec(context)) return;
  const existing =
    typeof context.paperclipTaskMarkdown === "string" ? context.paperclipTaskMarkdown : null;
  context.paperclipTaskMarkdown = appendCodingDeliverySuccessContract(existing);
}

/** Test/helper: whether the context's task markdown satisfies the standing contract. */
export function runContextHasCodingDeliverySuccessContract(
  context: Record<string, unknown>,
): boolean {
  const md =
    typeof context.paperclipTaskMarkdown === "string" ? context.paperclipTaskMarkdown : null;
  return taskMarkdownIncludesCodingDeliverySuccessContract(md);
}
