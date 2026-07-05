import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { accessApi, type HumanCompanyRole } from "../api/access";
import { queryKeys } from "../lib/queryKeys";

export function useCurrentCompanyMembershipRole(companyId: string | null | undefined) {
  const query = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });

  const membershipRole = useMemo(() => {
    if (!companyId) return null;
    const membership = query.data?.memberships?.find(
      (entry) => entry.companyId === companyId && entry.status === "active",
    );
    const role = membership?.membershipRole ?? null;
    if (role === "member") return "operator" satisfies HumanCompanyRole;
    return role;
  }, [companyId, query.data?.memberships]);

  return {
    ...query,
    membershipRole,
    isConsultant: membershipRole === "consultant",
  };
}
