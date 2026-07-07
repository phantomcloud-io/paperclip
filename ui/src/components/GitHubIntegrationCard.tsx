import { useEffect, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Building2,
  CheckCircle2,
  ChevronDown,
  Eye,
  Github,
  KeyRound,
  Loader2,
  Pencil,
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
import { useToast } from "@/context/ToastContext";
import { ConnectMethodCard } from "@/pages/CompanyIntegrationsConnectMethodCard";

/** Phantom Agent mark used for GitHub App branding (upload in GitHub App settings). */
const PHANTOM_AGENT_LOGO_SRC = "/brands/phantom-agent-logo.png";

type ConnectMethod = "organization" | "personal" | "manual";

type GitHubIntegrationCardProps = {
  companyId: string;
  integration: CompanyIntegration | null;
  onChanged: () => Promise<void>;
  /** Expand setup when returning from GitHub install redirect. */
  openAfterConnect?: boolean;
};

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

function contentsPermissionLabel(permission: GitHubContentsPermission | undefined): string {
  return permission === "write" ? "Read & write" : "Read only";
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

export function GitHubIntegrationCard({
  companyId,
  integration,
  onChanged,
  openAfterConnect = false,
}: GitHubIntegrationCardProps) {
  const { pushToast } = useToast();
  const githubConfig = asGitHubConfig(integration?.config);
  const status = githubStatusLabel(integration);
  const connected = isGitHubConnected(integration);

  const [expanded, setExpanded] = useState(false);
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
  const [githubTestMessage, setGithubTestMessage] = useState<{
    tone: "success" | "error";
    title: string;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (openAfterConnect) {
      setExpanded(true);
      return;
    }
    if (
      githubConfig.phase === "awaiting_install" ||
      githubConfig.phase === "awaiting_manifest_callback"
    ) {
      setExpanded(true);
    }
  }, [openAfterConnect, githubConfig.phase]);

  const startManifestMutation = useMutation({
    mutationFn: () => {
      if (connectMethod === "organization" && !orgLogin.trim()) {
        throw new Error("Enter your GitHub organization login to continue.");
      }
      return companyIntegrationsApi.startGitHubManifest(companyId, {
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
      companyIntegrationsApi.configureGitHubManual(companyId, input),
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
      await onChanged();
      setExpanded(false);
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
    mutationFn: () => companyIntegrationsApi.disconnect(companyId, integration!.id),
    onSuccess: async () => {
      setGithubTestMessage(null);
      setExpanded(false);
      await onChanged();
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

  const githubTestMutation = useMutation({
    mutationFn: (input?: { token?: string; githubHost?: string }) =>
      companyIntegrationsApi.testGitHubConnection(companyId, input),
    onSuccess: (result) => {
      if (result.ok) {
        const details: string[] = [];
        if (result.accountLogin) {
          details.push(`Authenticated as ${result.accountLogin}`);
        }
        if (result.flow === "pat" && result.scopes && result.scopes.length > 0) {
          details.push(`Scopes: ${result.scopes.join(", ")}`);
        }
        if (typeof result.repositoryCount === "number") {
          details.push(`Installation can access ${result.repositoryCount} repositories`);
        }
        if (result.configuredRepos && result.configuredRepos.length > 0) {
          const accessible = result.accessibleConfiguredRepos ?? [];
          details.push(
            accessible.length > 0
              ? `Allowlisted repos reachable: ${accessible.join(", ")}`
              : `None of the configured allowlist repos are reachable yet (${result.configuredRepos.join(", ")})`,
          );
        }
        setGithubTestMessage({
          tone: "success",
          title: "GitHub connection verified",
          text: details.join(" · "),
        });
      } else {
        setGithubTestMessage({
          tone: "error",
          title: "GitHub connection failed",
          text: result.error ?? "Could not verify GitHub credentials.",
        });
      }
    },
    onError: (error) => {
      setGithubTestMessage({
        tone: "error",
        title: "GitHub connection failed",
        text: error instanceof Error ? error.message : "Could not verify GitHub credentials.",
      });
    },
  });

  useEffect(() => {
    setGithubTestMessage(null);
  }, [githubHost, connectMethod, contentsPermission]);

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

  const setupPanel = (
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
            policies.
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
  );

  const managePanel = (
    <div className="space-y-4 border-t border-border pt-5">
      {githubConfig.flow === "pat" ? (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          Connected via legacy personal access token ·{" "}
          {contentsPermissionLabel(githubConfig.contentsPermission)}. Disconnect and reconnect with
          a GitHub App for the same path as hosted.
        </p>
      ) : null}
      {githubConfig.appSlug ? (
        <p className="text-sm text-muted-foreground">
          App <span className="font-mono text-foreground">{githubConfig.appSlug}</span>
          {githubConfig.accountLogin ? (
            <>
              {" "}
              · account <span className="font-mono text-foreground">{githubConfig.accountLogin}</span>
            </>
          ) : null}
          {integration?.externalRef ? (
            <>
              {" "}
              · installation{" "}
              <span className="font-mono text-foreground">{integration.externalRef}</span>
            </>
          ) : null}
          {" "}
          · {contentsPermissionLabel(githubConfig.contentsPermission)}
        </p>
      ) : null}
      {githubConfig.appSlug ? (
        <p className="text-xs text-muted-foreground">
          GitHub does not accept a logo in the manifest. Set the Phantom Agent mark under Display
          information in{" "}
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

      {githubTestMessage ? (
        githubTestMessage.tone === "error" ? (
          <div
            className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
            role="alert"
          >
            <p className="font-medium">{githubTestMessage.title}</p>
            <p className="mt-1 text-destructive/90">{githubTestMessage.text}</p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground/80">{githubTestMessage.title}.</span>{" "}
            {githubTestMessage.text}
          </p>
        )
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={githubTestMutation.isPending || disconnectMutation.isPending}
          onClick={() => githubTestMutation.mutate(undefined)}
        >
          {githubTestMutation.isPending ? "Testing…" : "Test connection"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => disconnectMutation.mutate()}
          disabled={disconnectMutation.isPending || githubTestMutation.isPending}
        >
          {disconnectMutation.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Unplug className="h-4 w-4" />
          )}
          Disconnect
        </Button>
      </div>
    </div>
  );

  return (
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
              Connect a Paperclip GitHub App so agents can access repositories for this company.
            </p>
            {connected && githubConfig.flow === "pat" && !expanded ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Connected via legacy personal access token ·{" "}
                {contentsPermissionLabel(githubConfig.contentsPermission)}. Disconnect and reconnect
                with a GitHub App for the same path as hosted.
              </p>
            ) : null}
            {connected && githubConfig.appSlug && !expanded ? (
              <p className="text-xs text-muted-foreground">
                App <span className="font-mono">{githubConfig.appSlug}</span>
                {" · "}
                {contentsPermissionLabel(githubConfig.contentsPermission)}
              </p>
            ) : null}
            {githubConfig.phase === "awaiting_install" && !expanded ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Finish GitHub App installation, then return here.
              </p>
            ) : null}
          </div>
        </div>

        {connected ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
          >
            {expanded ? "Hide" : "Manage"}
            <ChevronDown
              className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
          >
            {expanded ? "Hide" : "Set up"}
            <ChevronDown
              className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </Button>
        )}
      </div>

      {!connected && expanded ? setupPanel : null}
      {connected && expanded ? managePanel : null}
    </section>
  );
}

export function isGitHubIntegrationConnected(integration: CompanyIntegration | null): boolean {
  return isGitHubConnected(integration);
}
