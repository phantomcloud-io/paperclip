import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Github,
  Loader2,
  Plug,
  Unplug,
} from "lucide-react";
import type {
  Agent,
  AgentIntegrationGrant,
  CompanyIntegration,
  GitHubIntegrationConfig,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import {
  companyIntegrationsApi,
  submitGitHubManifestForm,
  type GitHubManualConfigureInput,
} from "@/api/companyIntegrations";
import { ApiError } from "@/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { Link, useLocation } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";

/** Phantom Agent mark used for GitHub App branding (upload in GitHub App settings). */
const PHANTOM_AGENT_LOGO_SRC = "/brands/phantom-agent-logo.png";

function githubAppSettingsUrl(config: GitHubIntegrationConfig): string | null {
  const slug = config.appSlug?.trim();
  if (!slug) return null;
  const host = (config.githubHost?.trim() || "github.com").replace(/^https?:\/\//, "");
  const org = config.orgLogin?.trim();
  if (org) {
    return `https://${host}/organizations/${encodeURIComponent(org)}/settings/apps/${encodeURIComponent(slug)}`;
  }
  return `https://${host}/settings/apps/${encodeURIComponent(slug)}`;
}

function asGitHubConfig(config: Record<string, unknown> | undefined): GitHubIntegrationConfig {
  return (config ?? {}) as GitHubIntegrationConfig;
}

function githubStatusLabel(integration: CompanyIntegration | null): {
  label: string;
  variant: "default" | "secondary" | "outline" | "destructive";
} {
  if (!integration || integration.status === "disconnected") {
    return { label: "Not connected", variant: "outline" };
  }
  if (integration.status === "error") {
    return { label: "Error", variant: "destructive" };
  }
  const phase = asGitHubConfig(integration.config).phase;
  if (phase === "awaiting_manifest_callback") {
    return { label: "Awaiting GitHub App creation", variant: "secondary" };
  }
  if (phase === "awaiting_install") {
    return { label: "Awaiting installation", variant: "secondary" };
  }
  if (integration.status === "connected" && (phase === "connected" || integration.externalRef)) {
    return { label: "Connected", variant: "default" };
  }
  return { label: integration.status, variant: "secondary" };
}

function isGitHubConnected(integration: CompanyIntegration | null): boolean {
  if (!integration || integration.status !== "connected") return false;
  const phase = asGitHubConfig(integration.config).phase;
  return phase === "connected" || Boolean(integration.externalRef);
}

function parseRepos(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function CompanyIntegrations() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const location = useLocation();

  const [showManual, setShowManual] = useState(false);
  const [orgLogin, setOrgLogin] = useState("");
  const [githubHost, setGithubHost] = useState("");
  const [manualForm, setManualForm] = useState({
    appId: "",
    installationId: "",
    privateKey: "",
    apiBaseUrl: "",
    githubHost: "",
    repos: "",
    clientId: "",
    webhookSecret: "",
  });

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Integrations" },
    ]);
  }, [selectedCompany?.name, setBreadcrumbs]);

  const searchParams = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const githubConnectedNotice = searchParams.get("github") === "connected";

  useEffect(() => {
    if (!githubConnectedNotice) return;
    pushToast({
      title: "GitHub connected",
      body: "Installation completed. You can allowlist agents below.",
      tone: "success",
    });
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [githubConnectedNotice, pushToast]);

  const integrationsQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.companyIntegrations.list(selectedCompanyId)
      : ["company-integrations", "__disabled__"],
    queryFn: () => companyIntegrationsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const githubIntegration =
    integrationsQuery.data?.find((item) => item.provider === "github") ?? null;
  const githubConfig = asGitHubConfig(githubIntegration?.config);
  const status = githubStatusLabel(githubIntegration);
  const connected = isGitHubConnected(githubIntegration);

  const agentsQuery = useQuery({
    queryKey: selectedCompanyId ? queryKeys.agents.list(selectedCompanyId) : ["agents", "__disabled__"],
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && connected,
  });

  const grantsQuery = useQuery({
    queryKey:
      selectedCompanyId && githubIntegration
        ? queryKeys.companyIntegrations.grants(selectedCompanyId, githubIntegration.id)
        : ["company-integrations", "grants", "__disabled__"],
    queryFn: () => companyIntegrationsApi.listGrants(selectedCompanyId!, githubIntegration!.id),
    enabled: !!selectedCompanyId && !!githubIntegration && connected,
  });

  const grantsByAgentId = useMemo(() => {
    const map = new Map<string, AgentIntegrationGrant>();
    for (const grant of grantsQuery.data ?? []) {
      map.set(grant.agentId, grant);
    }
    return map;
  }, [grantsQuery.data]);

  async function invalidateIntegrations() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.companyIntegrations.list(selectedCompanyId),
    });
    if (githubIntegration) {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.companyIntegrations.grants(selectedCompanyId, githubIntegration.id),
      });
    }
  }

  const startManifestMutation = useMutation({
    mutationFn: () =>
      companyIntegrationsApi.startGitHubManifest(selectedCompanyId!, {
        orgLogin: orgLogin.trim() || undefined,
        githubHost: githubHost.trim() || undefined,
      }),
    onSuccess: (result) => {
      submitGitHubManifestForm(result.githubManifestUrl, result.manifest);
    },
    onError: (error) => {
      pushToast({
        title: "Failed to start GitHub App creation",
        body: error instanceof Error ? error.message : "Unknown error",
        tone: "error",
      });
    },
  });

  const manualMutation = useMutation({
    mutationFn: (input: GitHubManualConfigureInput) =>
      companyIntegrationsApi.configureGitHubManual(selectedCompanyId!, input),
    onSuccess: async () => {
      setShowManual(false);
      setManualForm({
        appId: "",
        installationId: "",
        privateKey: "",
        apiBaseUrl: "",
        githubHost: "",
        repos: "",
        clientId: "",
        webhookSecret: "",
      });
      await invalidateIntegrations();
      pushToast({ title: "GitHub integration configured", tone: "success" });
    },
    onError: (error) => {
      pushToast({
        title: "Failed to configure GitHub",
        body: error instanceof Error ? error.message : "Unknown error",
        tone: "error",
      });
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      companyIntegrationsApi.disconnect(selectedCompanyId!, githubIntegration!.id),
    onSuccess: async () => {
      await invalidateIntegrations();
      pushToast({ title: "GitHub disconnected", tone: "success" });
    },
    onError: (error) => {
      pushToast({
        title: "Failed to disconnect",
        body: error instanceof Error ? error.message : "Unknown error",
        tone: "error",
      });
    },
  });

  const grantMutation = useMutation({
    mutationFn: (input: { agentId: string; allowed: boolean }) =>
      companyIntegrationsApi.setGrants(selectedCompanyId!, githubIntegration!.id, {
        grants: [input],
      }),
    onSuccess: async (_grants, variables) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.companyIntegrations.grants(selectedCompanyId!, githubIntegration!.id),
      });
      pushToast({
        title: variables.allowed ? "Agent allowlisted" : "Agent access revoked",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: "Failed to update agent grant",
        body: error instanceof Error ? error.message : "Unknown error",
        tone: "error",
      });
    },
  });

  function submitManual(event: FormEvent) {
    event.preventDefault();
    const repos = parseRepos(manualForm.repos);
    manualMutation.mutate({
      appId: manualForm.appId.trim(),
      installationId: manualForm.installationId.trim(),
      privateKey: manualForm.privateKey.trim(),
      apiBaseUrl: manualForm.apiBaseUrl.trim() || undefined,
      githubHost: manualForm.githubHost.trim() || undefined,
      repos: repos.length > 0 ? repos : undefined,
      clientId: manualForm.clientId.trim() || undefined,
      webhookSecret: manualForm.webhookSecret.trim() || undefined,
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

  const agents = (agentsQuery.data ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="max-w-5xl space-y-8">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Plug className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Integrations</h1>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Connect external providers for this company and control which agents may use them.
          Integration credentials are stored in Secrets; this page never shows secret material.
        </p>
      </div>

      <section className="rounded-lg border border-border p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 overflow-hidden rounded-md border border-border bg-background p-1">
              <img
                src={PHANTOM_AGENT_LOGO_SRC}
                alt="Phantom Agent"
                className="h-8 w-8 object-contain"
                width={32}
                height={32}
              />
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold">GitHub</h2>
                <Badge variant={status.variant}>{status.label}</Badge>
              </div>
              <p className="text-sm text-muted-foreground">
                Connect a Paperclip GitHub App (Phantom Agent) so agents can access repositories for
                this company.
              </p>
              {connected && githubConfig.appSlug ? (
                <p className="text-xs text-muted-foreground">
                  App <span className="font-mono">{githubConfig.appSlug}</span>
                  {githubConfig.accountLogin ? (
                    <>
                      {" "}
                      · account <span className="font-mono">{githubConfig.accountLogin}</span>
                    </>
                  ) : null}
                  {githubIntegration?.externalRef ? (
                    <>
                      {" "}
                      · installation <span className="font-mono">{githubIntegration.externalRef}</span>
                    </>
                  ) : null}
                </p>
              ) : null}
              {connected && githubConfig.appSlug ? (
                <p className="text-xs text-muted-foreground">
                  GitHub does not accept a logo in the manifest. Set the Phantom Agent mark under
                  Display information in{" "}
                  {githubAppSettingsUrl(githubConfig) ? (
                    <a
                      href={githubAppSettingsUrl(githubConfig)!}
                      target="_blank"
                      rel="noreferrer"
                      className="text-primary underline"
                    >
                      App settings
                    </a>
                  ) : (
                    "App settings"
                  )}
                  {" · "}
                  <a
                    href={PHANTOM_AGENT_LOGO_SRC}
                    download="phantom-agent-logo.png"
                    className="text-primary underline"
                  >
                    Download logo
                  </a>
                  .
                </p>
              ) : null}
              {githubConfig.phase === "awaiting_install" ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  GitHub App created. Finish installing it on the org or repositories, then return here.
                </p>
              ) : null}
            </div>
          </div>

          {connected ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => disconnectMutation.mutate()}
              disabled={disconnectMutation.isPending}
            >
              {disconnectMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Unplug className="h-4 w-4" />
              )}
              Disconnect
            </Button>
          ) : null}
        </div>

        {!connected ? (
          <div className="space-y-4 border-t border-border pt-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-sm">
                <span className="text-muted-foreground">Organization login (optional)</span>
                <Input
                  value={orgLogin}
                  onChange={(event) => setOrgLogin(event.target.value)}
                  placeholder="my-org"
                  autoComplete="off"
                />
              </label>
              <label className="space-y-1.5 text-sm">
                <span className="text-muted-foreground">GitHub host (optional)</span>
                <Input
                  value={githubHost}
                  onChange={(event) => setGithubHost(event.target.value)}
                  placeholder="github.com"
                  autoComplete="off"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => startManifestMutation.mutate()}
                disabled={startManifestMutation.isPending}
              >
                {startManifestMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Github className="h-4 w-4" />
                )}
                Create GitHub App
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowManual((value) => !value)}
              >
                {showManual ? "Hide manual configure" : "Manually configure"}
              </Button>
            </div>

            {showManual ? (
              <form onSubmit={submitManual} className="space-y-3 rounded-md border border-border p-4">
                <p className="text-sm text-muted-foreground">
                  Use this path for an existing GitHub App or GitHub Enterprise Server installation.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5 text-sm">
                    <span>App ID</span>
                    <Input
                      required
                      value={manualForm.appId}
                      onChange={(event) =>
                        setManualForm((current) => ({ ...current, appId: event.target.value }))
                      }
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span>Installation ID</span>
                    <Input
                      required
                      value={manualForm.installationId}
                      onChange={(event) =>
                        setManualForm((current) => ({
                          ...current,
                          installationId: event.target.value,
                        }))
                      }
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span>API base URL (optional)</span>
                    <Input
                      value={manualForm.apiBaseUrl}
                      onChange={(event) =>
                        setManualForm((current) => ({ ...current, apiBaseUrl: event.target.value }))
                      }
                      placeholder="https://api.github.com"
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span>GitHub host (optional)</span>
                    <Input
                      value={manualForm.githubHost}
                      onChange={(event) =>
                        setManualForm((current) => ({ ...current, githubHost: event.target.value }))
                      }
                      placeholder="github.com"
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span>Client ID (optional)</span>
                    <Input
                      value={manualForm.clientId}
                      onChange={(event) =>
                        setManualForm((current) => ({ ...current, clientId: event.target.value }))
                      }
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span>Webhook secret (optional)</span>
                    <Input
                      type="password"
                      value={manualForm.webhookSecret}
                      onChange={(event) =>
                        setManualForm((current) => ({
                          ...current,
                          webhookSecret: event.target.value,
                        }))
                      }
                      autoComplete="off"
                    />
                  </label>
                </div>
                <label className="block space-y-1.5 text-sm">
                  <span>Private key (PEM)</span>
                  <Textarea
                    required
                    value={manualForm.privateKey}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, privateKey: event.target.value }))
                    }
                    rows={6}
                    className="font-mono text-xs"
                    placeholder="-----BEGIN RSA PRIVATE KEY-----"
                    autoComplete="off"
                  />
                </label>
                <label className="block space-y-1.5 text-sm">
                  <span>Repos (optional, comma or newline separated)</span>
                  <Textarea
                    value={manualForm.repos}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, repos: event.target.value }))
                    }
                    rows={3}
                    placeholder="org/repo-one&#10;org/repo-two"
                    autoComplete="off"
                  />
                </label>
                <Button type="submit" disabled={manualMutation.isPending}>
                  {manualMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                  Save manual configuration
                </Button>
              </form>
            ) : null}
          </div>
        ) : null}
      </section>

      {connected && githubIntegration ? (
        <section className="rounded-lg border border-border p-5 space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">Agent allowlist</h2>
            <p className="text-sm text-muted-foreground">
              Only allowlisted agents receive observe-mode GitHub credentials. You can also manage this
              from each agent&apos;s Configuration tab.
            </p>
          </div>

          {agentsQuery.isLoading || grantsQuery.isLoading ? (
            <div className="text-sm text-muted-foreground">Loading agents…</div>
          ) : agents.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No agents yet.{" "}
              <Link to="/agents/new" className="text-primary underline">
                Create an agent
              </Link>{" "}
              to grant access.
            </p>
          ) : (
            <div className="divide-y divide-border rounded-md border border-border">
              {agents.map((agent) => (
                <AgentGrantRow
                  key={agent.id}
                  agent={agent}
                  allowed={grantsByAgentId.get(agent.id)?.allowed === true}
                  pending={
                    grantMutation.isPending && grantMutation.variables?.agentId === agent.id
                  }
                  onToggle={(allowed) =>
                    grantMutation.mutate({ agentId: agent.id, allowed })
                  }
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}

function AgentGrantRow({
  agent,
  allowed,
  pending,
  onToggle,
}: {
  agent: Agent;
  allowed: boolean;
  pending: boolean;
  onToggle: (allowed: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0 space-y-0.5">
        <div className="truncate text-sm font-medium">
          <Link to={`/agents/${agent.urlKey || agent.id}`} className="hover:underline">
            {agent.name}
          </Link>
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {agent.role}
          {agent.urlKey ? ` · ${agent.urlKey}` : null}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs text-muted-foreground">{allowed ? "Allowed" : "Revoked"}</span>
        <ToggleSwitch
          checked={allowed}
          disabled={pending}
          onCheckedChange={(value) => onToggle(value)}
          aria-label={`Toggle GitHub access for ${agent.name}`}
        />
      </div>
    </div>
  );
}
