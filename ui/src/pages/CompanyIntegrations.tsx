import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  CheckCircle2,
  Eye,
  Github,
  KeyRound,
  Loader2,
  Pencil,
  Plug,
  Unplug,
  User,
} from "lucide-react";
import type {
  CompanyIntegration,
  GitHubContentsPermission,
  GitHubIntegrationConfig,
} from "@paperclipai/shared";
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
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { useLocation } from "@/lib/router";
import { cn } from "@/lib/utils";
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

type ConnectMethod = "organization" | "personal" | "manual";

/** Phantom Agent mark used for GitHub App branding (upload in GitHub App settings). */
const PHANTOM_AGENT_LOGO_SRC = "/brands/phantom-agent-logo.png";

function contentsPermissionLabel(permission: GitHubContentsPermission | undefined): string {
  return permission === "write" ? "Read & write" : "Read only";
}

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

  const [connectMethod, setConnectMethod] = useState<ConnectMethod>("organization");
  const [contentsPermission, setContentsPermission] =
    useState<GitHubContentsPermission>("read");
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
      body: "Installation completed. All agents in this company can use it.",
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

  async function invalidateIntegrations() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.companyIntegrations.list(selectedCompanyId),
    });
  }

  const startManifestMutation = useMutation({
    mutationFn: () => {
      if (connectMethod === "organization" && !orgLogin.trim()) {
        throw new Error("Enter your GitHub organization login to continue.");
      }
      return companyIntegrationsApi.startGitHubManifest(selectedCompanyId!, {
        orgLogin: connectMethod === "organization" ? orgLogin.trim() : undefined,
        githubHost: githubHost.trim() || undefined,
        contentsPermission,
      });
    },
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
      contentsPermission,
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
                  {" "}
                  · {contentsPermissionLabel(githubConfig.contentsPermission)}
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
          <div className="space-y-6 border-t border-border pt-5">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">How do you want to connect?</h3>
              <p className="text-sm text-muted-foreground">
                Auto-create a GitHub App under an organization or your personal account, or paste
                credentials for an app you already manage.
              </p>
            </div>

            <div
              className="grid gap-3 sm:grid-cols-3"
              role="radiogroup"
              aria-label="GitHub connection method"
            >
              <ConnectMethodCard
                selected={connectMethod === "organization"}
                icon={Building2}
                title="Organization"
                description="Create the app under a GitHub org. Best for teams and shared repos."
                recommended
                onSelect={() => setConnectMethod("organization")}
              />
              <ConnectMethodCard
                selected={connectMethod === "personal"}
                icon={User}
                title="Personal account"
                description="Create the app under your personal GitHub user. Fine for solo setups."
                onSelect={() => setConnectMethod("personal")}
              />
              <ConnectMethodCard
                selected={connectMethod === "manual"}
                icon={KeyRound}
                title="Manual configure"
                description="Paste App ID, installation ID, and PEM for an existing app or GHES."
                onSelect={() => setConnectMethod("manual")}
              />
            </div>

            <div className="space-y-3">
              <div className="space-y-1">
                <h3 className="text-sm font-medium">Repository access</h3>
                <p className="text-sm text-muted-foreground">
                  Defaults to read-only. Choose write only if agents should push commits directly
                  (no pull request required). Branch protection still applies.
                </p>
              </div>
              <div
                className="grid gap-3 sm:grid-cols-2"
                role="radiogroup"
                aria-label="Repository access level"
              >
                <ConnectMethodCard
                  selected={contentsPermission === "read"}
                  icon={Eye}
                  title="Read only"
                  description="Clone and browse repositories. Safest default for observe-mode access."
                  recommended
                  onSelect={() => setContentsPermission("read")}
                />
                <ConnectMethodCard
                  selected={contentsPermission === "write"}
                  icon={Pencil}
                  title="Read & write"
                  description="Direct push to repositories. GitHub will ask you to approve write access."
                  onSelect={() => setContentsPermission("write")}
                />
              </div>
              {contentsPermission === "write" ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  Write access lets the GitHub App push commits. Prefer protected branches and review
                  policies. Agents still need install-token wiring for git push in a later step.
                </p>
              ) : null}
            </div>

            {connectMethod === "organization" || connectMethod === "personal" ? (
              <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                {connectMethod === "organization" ? (
                  <label className="block space-y-1.5 text-sm">
                    <span className="font-medium">Organization login</span>
                    <Input
                      value={orgLogin}
                      onChange={(event) => setOrgLogin(event.target.value)}
                      placeholder="my-org"
                      autoComplete="off"
                      aria-describedby="github-org-hint"
                    />
                    <span id="github-org-hint" className="block text-xs text-muted-foreground">
                      The org slug from github.com/your-org — you need admin access.
                    </span>
                  </label>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Creates a Paperclip GitHub App under the personal account you&apos;re signed into on
                    GitHub, then walks you through installing it on repositories.
                  </p>
                )}

                <details className="group text-sm">
                  <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                    Advanced: GitHub host
                  </summary>
                  <label className="mt-3 block space-y-1.5">
                    <span className="text-muted-foreground">Host</span>
                    <Input
                      value={githubHost}
                      onChange={(event) => setGithubHost(event.target.value)}
                      placeholder="github.com"
                      autoComplete="off"
                    />
                    <span className="block text-xs text-muted-foreground">
                      Leave blank for github.com. Use your GHES hostname when applicable.
                    </span>
                  </label>
                </details>

                <Button
                  onClick={() => startManifestMutation.mutate()}
                  disabled={
                    startManifestMutation.isPending ||
                    (connectMethod === "organization" && !orgLogin.trim())
                  }
                >
                  {startManifestMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Github className="h-4 w-4" />
                  )}
                  {connectMethod === "organization"
                    ? "Create GitHub App for organization"
                    : "Create GitHub App for personal account"}
                </Button>
              </div>
            ) : (
              <form
                onSubmit={submitManual}
                className="space-y-4 rounded-lg border border-border bg-muted/20 p-4"
              >
                <p className="text-sm text-muted-foreground">
                  For an existing GitHub App or GitHub Enterprise Server. Credentials are stored in
                  Secrets and never shown again.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5 text-sm">
                    <span className="font-medium">App ID</span>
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
                    <span className="font-medium">Installation ID</span>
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
                    <span className="text-muted-foreground">API base URL (optional)</span>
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
                    <span className="text-muted-foreground">GitHub host (optional)</span>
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
                    <span className="text-muted-foreground">Client ID (optional)</span>
                    <Input
                      value={manualForm.clientId}
                      onChange={(event) =>
                        setManualForm((current) => ({ ...current, clientId: event.target.value }))
                      }
                      autoComplete="off"
                    />
                  </label>
                  <label className="space-y-1.5 text-sm">
                    <span className="text-muted-foreground">Webhook secret (optional)</span>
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
                  <span className="font-medium">Private key (PEM)</span>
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
                  <span className="text-muted-foreground">Repos (optional)</span>
                  <Textarea
                    value={manualForm.repos}
                    onChange={(event) =>
                      setManualForm((current) => ({ ...current, repos: event.target.value }))
                    }
                    rows={3}
                    placeholder={"org/repo-one\norg/repo-two"}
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
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}

function ConnectMethodCard({
  selected,
  icon: Icon,
  title,
  description,
  recommended,
  onSelect,
}: {
  selected: boolean;
  icon: typeof Building2;
  title: string;
  description: string;
  recommended?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex h-full flex-col gap-3 rounded-lg border p-4 text-left transition-colors",
        "hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-foreground/30 bg-muted/30 shadow-sm"
          : "border-border bg-background",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div
          className={cn(
            "rounded-md border p-2",
            selected ? "border-foreground/20 bg-background" : "border-border",
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
        </div>
        {recommended ? (
          <Badge variant="secondary" className="shrink-0 text-[10px] font-medium uppercase tracking-wide">
            Recommended
          </Badge>
        ) : null}
      </div>
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{title}</span>
          <span
            aria-hidden
            className={cn(
              "ml-auto h-3.5 w-3.5 shrink-0 rounded-full border",
              selected ? "border-foreground bg-foreground" : "border-muted-foreground/40",
            )}
          />
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
    </button>
  );
}
