import { useEffect, useMemo } from "react";
import { Sparkles } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { Navigate, useLocation, useNavigate } from "@/lib/router";
import { AgentRuntimeProvidersTab } from "./AgentRuntimeProvidersTab";
import { ModelProvidersTab } from "./ModelProvidersTab";

export type AiProvidersTab = "model-providers" | "agent-runtime-providers";

export function aiProvidersTabFromPath(pathname: string): AiProvidersTab {
  if (pathname.includes("/agent-runtime-providers")) {
    return "agent-runtime-providers";
  }
  return "model-providers";
}

export function aiProvidersTabHref(tab: AiProvidersTab): string {
  return tab === "agent-runtime-providers"
    ? "/company/settings/ai-providers/agent-runtime-providers"
    : "/company/settings/ai-providers/model-providers";
}

export function AiProviders() {
  const { selectedCompany } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = useMemo(
    () => aiProvidersTabFromPath(location.pathname),
    [location.pathname],
  );

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "AI Providers" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);

  function handleTabChange(value: string) {
    const next = value as AiProvidersTab;
    if (next === activeTab) return;
    navigate(aiProvidersTabHref(next));
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-4 md:p-6">
      <header className="space-y-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">AI Providers</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          Model providers choose which LLM API powers chat and inference. Agent runtime providers
          choose which AI runtime subscription executes agent work on Phantom.
        </p>
      </header>

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-6">
        <TabsList variant="line" className="justify-start">
          <TabsTrigger value="model-providers">Model Providers</TabsTrigger>
          <TabsTrigger value="agent-runtime-providers">Agent Runtime Providers</TabsTrigger>
        </TabsList>

        <TabsContent value="model-providers">
          <ModelProvidersTab />
        </TabsContent>
        <TabsContent value="agent-runtime-providers">
          <AgentRuntimeProvidersTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Legacy route — redirects to tabbed AI Providers page. */
export function ModelProvidersRedirect() {
  return <Navigate to="/company/settings/ai-providers/model-providers" replace />;
}

/** Default AI Providers path → Model Providers tab. */
export function AiProvidersIndexRedirect() {
  return <Navigate to="/company/settings/ai-providers/model-providers" replace />;
}
