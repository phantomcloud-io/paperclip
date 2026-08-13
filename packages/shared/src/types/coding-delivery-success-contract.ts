/**
 * Coding delivery success contract (VAN-241 / VerifiedOutcome coding specialization).
 *
 * WHY
 * ---
 * Real-git tests prove Materialize → branch → commit → push → Observe works.
 * Skills mention the recipe. Production still allowed edit-only exits (a12d9dc9)
 * because the coding worker was never *told* this is the success path in the
 * task context that reaches Phantom.
 *
 * This module is the canonical text injected into `paperclipTaskMarkdown` whenever
 * a RepositoryDeliverySpec is attached. Standing contracts assert the marker and
 * recipe steps; deleting the heartbeat wire or emptying this text must go red.
 *
 * Not a universal completion model — coding specialization of VerifiedOutcome only.
 */

export const CODING_DELIVERY_SUCCESS_CONTRACT_MARKER = "CODING_DELIVERY_SUCCESS_CONTRACT_V1";

/** Substrings the standing contract requires in the injected block (mutation targets). */
export const CODING_DELIVERY_SUCCESS_CONTRACT_REQUIRED_SNIPPETS = [
  CODING_DELIVERY_SUCCESS_CONTRACT_MARKER,
  "detached HEAD",
  "git checkout -b",
  "git commit",
  "git push",
  "repository_pushed",
] as const;

/**
 * Canonical success recipe the coding worker must follow when repos are materialized
 * at a pinned commit (detached HEAD).
 */
export function buildCodingDeliverySuccessContractMarkdown(): string {
  return [
    `## ${CODING_DELIVERY_SUCCESS_CONTRACT_MARKER}`,
    "",
    "This run materializes scoped repositories at a **pinned commit in detached HEAD**.",
    "Edit-only work is **not** success. Paperclip requires verified outcome kind `repository_pushed`.",
    "",
    "Expected success recipe:",
    "1. Create/choose a delivery branch from detached HEAD: `git checkout -b <delivery-branch>`",
    "2. Make the required changes",
    "3. Verify with the smallest check that proves the change",
    "4. Stage and commit: `git add -A` then `git commit` (include required Co-Authored-By trailer)",
    "5. Push to the remote: `git push -u origin HEAD` (or `git push origin HEAD:refs/heads/<delivery-branch>`)",
    "",
    "If commit or push cannot complete (auth, non-fast-forward, missing tools), stop and report the blocker.",
    "Do not claim the task shipped from a dirty working tree.",
  ].join("\n");
}

export function taskMarkdownIncludesCodingDeliverySuccessContract(
  taskMarkdown: string | null | undefined,
): boolean {
  if (typeof taskMarkdown !== "string" || taskMarkdown.length === 0) return false;
  return CODING_DELIVERY_SUCCESS_CONTRACT_REQUIRED_SNIPPETS.every((snippet) =>
    taskMarkdown.includes(snippet),
  );
}

/**
 * Append the success contract to task markdown (idempotent).
 * When there is no prior markdown, the contract alone is still attached so the
 * worker cannot miss it on a repo-bound run.
 */
export function appendCodingDeliverySuccessContract(
  taskMarkdown: string | null | undefined,
): string {
  const block = buildCodingDeliverySuccessContractMarkdown();
  if (typeof taskMarkdown === "string" && taskMarkdown.includes(CODING_DELIVERY_SUCCESS_CONTRACT_MARKER)) {
    return taskMarkdown;
  }
  const prior = typeof taskMarkdown === "string" ? taskMarkdown.trimEnd() : "";
  return prior ? `${prior}\n\n${block}\n` : `${block}\n`;
}
