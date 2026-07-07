import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, Copy, Eye, HardDrive, Loader2, Pencil, Unplug } from "lucide-react";
import type { CompanyIntegration, GoogleDriveAccessLevel, GoogleDriveIntegrationConfig } from "@paperclipai/shared";
import { integrationDisplayName } from "@paperclipai/shared";
import { companyIntegrationsApi } from "@/api/companyIntegrations";
import { ApiError } from "@/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/context/ToastContext";
import { CopyText } from "@/components/CopyText";
import { ConnectMethodCard } from "@/pages/CompanyIntegrationsConnectMethodCard";

function asGoogleConfig(config: Record<string, unknown> | undefined): GoogleDriveIntegrationConfig {
  return (config ?? {}) as GoogleDriveIntegrationConfig;
}

function driveAccessLabel(access: GoogleDriveAccessLevel | undefined): string {
  return access === "write" ? "Read & write" : "Read only";
}

function googleStatusLabel(integration: CompanyIntegration | null): {
  label: string;
  variant: "default" | "secondary" | "outline" | "destructive";
} {
  if (!integration || integration.status === "disconnected") {
    return { label: "Not connected", variant: "outline" };
  }
  if (integration.status === "error") {
    return { label: "Error", variant: "destructive" };
  }
  const phase = asGoogleConfig(integration.config).phase;
  if (phase === "awaiting_oauth_callback") {
    return { label: "Awaiting Google consent", variant: "secondary" };
  }
  if (integration.status === "connected" && (phase === "connected" || integration.externalRef)) {
    return { label: "Connected", variant: "default" };
  }
  return { label: integration.status, variant: "secondary" };
}

function isGoogleDriveConnected(integration: CompanyIntegration | null): boolean {
  if (!integration || integration.status !== "connected") return false;
  const phase = asGoogleConfig(integration.config).phase;
  return phase === "connected" || Boolean(integration.externalRef);
}

type GoogleDriveIntegrationCardProps = {
  companyId: string;
  integration: CompanyIntegration | null;
  onChanged: () => Promise<void>;
};

export function GoogleDriveIntegrationCard({
  companyId,
  integration,
  onChanged,
}: GoogleDriveIntegrationCardProps) {
  const { pushToast } = useToast();
  const displayName = integrationDisplayName("google");
  const config = asGoogleConfig(integration?.config);
  const status = googleStatusLabel(integration);
  const connected = isGoogleDriveConnected(integration);

  const [clientId, setClientId] = useState(config.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [driveAccess, setDriveAccess] = useState<GoogleDriveAccessLevel>(
    config.driveAccess ?? "read",
  );
  const [rootFolderId, setRootFolderId] = useState(config.rootFolderId ?? "");
  const [expanded, setExpanded] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(config.rootFolderId),
  );

  const redirectUri = `${window.location.origin}/api/companies/${companyId}/integrations/google/oauth/callback`;

  const connectMutation = useMutation({
    mutationFn: () => {
      const trimmedClientId = clientId.trim();
      const trimmedClientSecret = clientSecret.trim();
      if (!trimmedClientId || !trimmedClientSecret) {
        throw new Error("Enter your Google OAuth client ID and client secret.");
      }
      return companyIntegrationsApi.startGoogleDriveOAuth(companyId, {
        clientId: trimmedClientId,
        clientSecret: trimmedClientSecret,
        driveAccess,
        rootFolderId: rootFolderId.trim() || undefined,
      });
    },
    onSuccess: (result) => {
      window.location.assign(result.authorizationUrl);
    },
    onError: (error) => {
      pushToast({
        title: `Failed to connect ${displayName}`,
        body: error instanceof ApiError ? error.message : error instanceof Error ? error.message : "Could not start Google OAuth.",
        tone: "error",
      });
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () => companyIntegrationsApi.disconnect(companyId, integration!.id),
    onSuccess: async () => {
      await onChanged();
      pushToast({ title: `${displayName} disconnected`, tone: "success" });
    },
    onError: (error) => {
      pushToast({
        title: `Failed to disconnect ${displayName}`,
        body: error instanceof ApiError ? error.message : "Disconnect failed.",
        tone: "error",
      });
    },
  });

  return (
    <section className="rounded-lg border border-border p-5 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-md border border-border bg-background p-2">
            <HardDrive className="h-6 w-6 text-muted-foreground" aria-hidden />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold">{displayName}</h2>
              <Badge variant={status.variant}>{status.label}</Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              Connect this company&apos;s Google Drive for agents. Separate from Sign in with Google.
            </p>
            {connected && config.connectedEmail ? (
              <p className="text-xs text-muted-foreground">
                Account <span className="font-mono">{config.connectedEmail}</span>
                {" · "}
                {driveAccessLabel(config.driveAccess)}
                {config.oauthClientId ? (
                  <>
                    {" "}
                    · client <span className="font-mono">{config.oauthClientId}</span>
                  </>
                ) : null}
                {config.rootFolderId ? (
                  <>
                    {" "}
                    · folder <span className="font-mono">{config.rootFolderId}</span>
                  </>
                ) : null}
              </p>
            ) : null}
            {config.phase === "awaiting_oauth_callback" ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Finish Google consent in the other tab, then return here.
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
            <ChevronDown className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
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
            <ChevronDown className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
          </Button>
        )}
      </div>

      {!connected && expanded ? (
        <div className="space-y-6 border-t border-border pt-5">
          <div className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">Drive access level</h3>
              <p className="text-sm text-muted-foreground">
                Uses full <span className="font-mono">drive</span> scope — agents can access shared
                drives and company folders (e.g. Marketing, Sales) for the connected account.
              </p>
            </div>
            <div
              className="grid gap-3 sm:grid-cols-2"
              role="radiogroup"
              aria-label="Google Drive access level"
            >
              <ConnectMethodCard
                selected={driveAccess === "read"}
                icon={Eye}
                title="Read only"
                description="Agents can read files in the connected account's Drive and shared drives."
                recommended
                onSelect={() => setDriveAccess("read")}
              />
              <ConnectMethodCard
                selected={driveAccess === "write"}
                icon={Pencil}
                title="Read & write"
                description="Agents can read, create, and update files in Drive and shared drives."
                onSelect={() => setDriveAccess("write")}
              />
            </div>
          </div>

          <div className="space-y-3">
            <button
              type="button"
              className="text-sm text-primary underline"
              onClick={() => setShowAdvanced((value) => !value)}
            >
              {showAdvanced ? "Hide" : "Show"} connection details
            </button>
            {showAdvanced ? (
              <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                <div className="space-y-1">
                  <p className="text-sm text-muted-foreground">
                    Create a <span className="font-medium">Web application</span> OAuth client in{" "}
                    <a
                      href="https://console.cloud.google.com/apis/credentials"
                      target="_blank"
                      rel="noreferrer"
                      className="text-primary underline"
                    >
                      Google Cloud Console
                    </a>
                    , enable the Google Drive API, and add this redirect URI:
                  </p>
                  <div className="flex items-start gap-2">
                    <p className="min-w-0 flex-1 font-mono text-xs text-muted-foreground break-all">
                      {redirectUri}
                    </p>
                    <CopyText
                      text={redirectUri}
                      ariaLabel="Copy redirect URI"
                      className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                      copiedLabel="Redirect URI copied"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </CopyText>
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-sm">
                    <span className="font-medium">Client ID</span>
                    <Input
                      value={clientId}
                      onChange={(event) => setClientId(event.target.value)}
                      placeholder="1234567890-abc.apps.googleusercontent.com"
                      autoComplete="off"
                    />
                  </label>
                  <label className="block space-y-1.5 text-sm">
                    <span className="font-medium">Client secret</span>
                    <Input
                      type="password"
                      value={clientSecret}
                      onChange={(event) => setClientSecret(event.target.value)}
                      placeholder="GOCSPX-..."
                      autoComplete="off"
                    />
                  </label>
                </div>
                <label className="block space-y-1.5 text-sm">
                  <span className="text-muted-foreground">Root folder ID (optional)</span>
                  <Input
                    value={rootFolderId}
                    onChange={(event) => setRootFolderId(event.target.value)}
                    placeholder="Google Drive folder ID for agent-created files"
                    autoComplete="off"
                  />
                </label>
              </div>
            ) : null}
          </div>

          <div className="flex justify-end">
            <Button
              onClick={() => connectMutation.mutate()}
              disabled={connectMutation.isPending}
            >
              {connectMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <HardDrive className="h-4 w-4" />
              )}
              Connect {displayName}
            </Button>
          </div>
        </div>
      ) : null}

      {connected && expanded ? (
        <div className="space-y-4 border-t border-border pt-5">
          <p className="text-sm text-muted-foreground">
            Connected as <span className="font-mono text-foreground">{config.connectedEmail}</span>
            {" · "}
            {driveAccessLabel(config.driveAccess)}
            {config.rootFolderId ? (
              <>
                {" · "}
                folder <span className="font-mono text-foreground">{config.rootFolderId}</span>
              </>
            ) : null}
          </p>
          <div className="flex justify-end">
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
          </div>
        </div>
      ) : null}
    </section>
  );
}
