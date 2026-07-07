import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import { companyIntegrationsApi } from "@/api/companyIntegrations";
import { ApiError } from "@/api/client";
import { GitHubIntegrationCard, isGitHubIntegrationConnected } from "@/components/GitHubIntegrationCard";
import { GoogleDriveIntegrationCard } from "@/components/GoogleDriveIntegrationCard";
import { CompanyKnowledgeIntegrationCard } from "@/components/CompanyKnowledgeIntegrationCard";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { useLocation } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";

export function CompanyIntegrations() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const location = useLocation();

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Integrations" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);

  const searchParams = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const githubConnectedNotice = searchParams.get("github") === "connected";
  const googleConnectedNotice = searchParams.get("google") === "connected";
  const googleErrorNotice = searchParams.get("google") === "error";

  useEffect(() => {
    if (!githubConnectedNotice) return;
    pushToast({
      title: "GitHub connected",
      body: "Installation completed. All agents in this company can use it.",
      tone: "success",
    });
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [githubConnectedNotice, pushToast]);

  useEffect(() => {
    if (!googleConnectedNotice) return;
    pushToast({
      title: "Google Drive connected",
      body: "Company Drive access is ready for granted agents.",
      tone: "success",
    });
    const url = new URL(window.location.href);
    url.searchParams.delete("google");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [googleConnectedNotice, pushToast]);

  useEffect(() => {
    if (!googleErrorNotice) return;
    const reason = searchParams.get("reason");
    pushToast({
      title: "Google Drive connection failed",
      body: reason ? `Google returned: ${reason}` : "OAuth was cancelled or denied.",
      tone: "error",
    });
    const url = new URL(window.location.href);
    url.searchParams.delete("google");
    url.searchParams.delete("reason");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [googleErrorNotice, pushToast, searchParams]);

  const integrationsQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.companyIntegrations.list(selectedCompanyId)
      : ["company-integrations", "__disabled__"],
    queryFn: () => companyIntegrationsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const githubIntegration =
    integrationsQuery.data?.find((item) => item.provider === "github") ?? null;
  const googleIntegration =
    integrationsQuery.data?.find((item) => item.provider === "google") ?? null;
  const githubConnected = isGitHubIntegrationConnected(githubIntegration);

  async function invalidateIntegrations() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.companyIntegrations.list(selectedCompanyId),
    });
  }

  if (!selectedCompanyId) {
    return <div className="text-sm text-muted-foreground">Select a company to manage integrations.</div>;
  }

  if (integrationsQuery.isLoading) {
    return <div className="text-sm text-muted-foreground">Loading integrations…</div>;
  }

  if (integrationsQuery.error) {
    const message =
      integrationsQuery.error instanceof ApiError && integrationsQuery.error.status === 403
        ? "You do not have permission to manage company integrations."
        : integrationsQuery.error instanceof Error
          ? integrationsQuery.error.message
          : "Failed to load integrations.";
    return <div className="text-sm text-destructive">{message}</div>;
  }

  return (
    <div className="max-w-5xl space-y-8">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Plug className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Integrations</h1>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Connect external providers for this company. All agents can use connected integrations.
          Credentials are stored in Secrets; this page never shows secret material.
        </p>
      </div>

      <GitHubIntegrationCard
        companyId={selectedCompanyId}
        integration={githubIntegration}
        onChanged={invalidateIntegrations}
        openAfterConnect={githubConnectedNotice}
      />

      <CompanyKnowledgeIntegrationCard
        companyId={selectedCompanyId}
        githubIntegration={githubIntegration}
        githubConnected={githubConnected}
      />

      <GoogleDriveIntegrationCard
        companyId={selectedCompanyId}
        integration={googleIntegration}
        onChanged={invalidateIntegrations}
      />
    </div>
  );
}
