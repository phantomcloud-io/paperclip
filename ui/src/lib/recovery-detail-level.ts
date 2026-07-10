import type { CurrentBoardAccess } from "../api/access";

export type RecoveryDetailLevel = "founder" | "operator";

const OPERATOR_MEMBERSHIP_ROLES = new Set<string>(["operator"]);

/**
 * Resolves how much orchestration detail recovery UI should show.
 * Presentation only — does not change permissions or server behavior.
 */
export function resolveRecoveryDetailLevel(
  companyId: string | null | undefined,
  boardAccess: CurrentBoardAccess | null | undefined,
): RecoveryDetailLevel {
  if (!boardAccess) return "founder";
  if (boardAccess.source === "local_implicit" || boardAccess.isInstanceAdmin) {
    return "operator";
  }
  if (!companyId) return "founder";

  const membership = boardAccess.memberships?.find(
    (item) => item.companyId === companyId && item.status === "active",
  );
  if (!membership?.membershipRole) {
    return boardAccess.companyIds.includes(companyId) ? "founder" : "founder";
  }
  if (OPERATOR_MEMBERSHIP_ROLES.has(membership.membershipRole)) {
    return "operator";
  }
  return "founder";
}

export function isOperatorRecoveryDetailLevel(level: RecoveryDetailLevel): boolean {
  return level === "operator";
}
