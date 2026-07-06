import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { accessApi, type HumanCompanyRole } from "../api/access";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";

const MOBILE_FULL_NAV_ROLES = new Set<HumanCompanyRole>(["owner", "admin"]);

function roleAllowsMobileSidebar(
  role: HumanCompanyRole | null,
  isInstanceAdmin: boolean,
  source: string | undefined,
): boolean {
  if (isInstanceAdmin) return true;
  if (source === "local_implicit") return true;
  if (!role) return false;
  return MOBILE_FULL_NAV_ROLES.has(role);
}

/**
 * Mobile sidebar is reserved for company owners/admins (and local board context).
 * Everyone else uses bottom nav + in-page chrome only.
 */
export function useMobileAdminNavigation() {
  const { selectedCompanyId } = useCompany();
  const query = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });

  const membershipRole = useMemo(() => {
    if (!selectedCompanyId) return null;
    const membership = query.data?.memberships?.find(
      (entry) => entry.companyId === selectedCompanyId && entry.status === "active",
    );
    const role = membership?.membershipRole ?? null;
    if (role === "member") return "operator" satisfies HumanCompanyRole;
    return role;
  }, [selectedCompanyId, query.data?.memberships]);

  const canOpenMobileSidebar = roleAllowsMobileSidebar(
    membershipRole,
    query.data?.isInstanceAdmin === true,
    query.data?.source,
  );

  return {
    ...query,
    membershipRole,
    canOpenMobileSidebar,
  };
}
