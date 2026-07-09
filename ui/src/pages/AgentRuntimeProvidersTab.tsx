import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER,
  RUNTIME_PROVIDER_IDS,
  RUNTIME_PROVIDER_SECRET_KEYS,
  runtimeProviderDisplayName,
  type CompanyRuntimeProvider,
  type RuntimeProviderId,
} from "@paperclipai/shared";
import { Bot, ChevronDown, Code2, KeyRound, MousePointer2, Star, Terminal } from "lucide-react";
import { runtimeProvidersApi } from "@/api/runtimeProviders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";

const RUNTIME_PROVIDER_DESCRIPTIONS: Record<RuntimeProviderId, string> = {
  cursor:
    "Powers Cursor-based agent execution on Phantom. Used when agents run on the cursor-agent runtime with your company's subscription.",
  codex: "Powers OpenAI Codex-based agent execution for company agents on Phantom.",
  claude_code: "Powers Claude Code-based agent execution for company agents on Phantom.",
};

function runtimeProviderIcon(providerId: RuntimeProviderId) {
  switch (providerId) {
    case "cursor":
      return MousePointer2;
    case "codex":
      return Terminal;
    case "claude_code":
      return Code2;
    default:
      return Bot;
  }
}

function statusLabel(row: CompanyRuntimeProvider | undefined): {
  label: string;
  variant: "default" | "secondary" | "outline" | "destructive";
} {
  if (!row || row.status === "disconnected") {
    return { label: "Not connected", variant: "outline" };
  }
  if (row.status === "error") {
    return { label: "Error", variant: "destructive" };
  }
  return { label: "Connected", variant: "default" };
}

type RuntimeProviderCardProps = {
  companyId: string;
  providerId: RuntimeProviderId;
  row: CompanyRuntimeProvider | undefined;
  makeDefaultOnConnect: boolean;
  onChanged: () => Promise<void>;
};

function RuntimeProviderCard({
  companyId,
  providerId,
  row,
  makeDefaultOnConnect,
  onChanged,
}: RuntimeProviderCardProps) {
  const { pushToast } = useToast();
  const displayName = runtimeProviderDisplayName(providerId);
  const Icon = runtimeProviderIcon(providerId);
  const status = statusLabel(row);
  const connected = row?.status === "connected";
  const [expanded, setExpanded] = useState(false);
  const [apiKey, setApiKey] = useState("");

  useEffect(() => {
    setApiKey("");
  }, [providerId, row?.id]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (row) {
        return runtimeProvidersApi.update(row.id, {
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        });
      }
      return runtimeProvidersApi.connect(companyId, {
        provider: providerId,
        apiKey: apiKey.trim(),
        agentRuntimeSlug: DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER[providerId],
        isDefault: makeDefaultOnConnect,
      });
    },
    onSuccess: async () => {
      setApiKey("");
      pushToast({ title: `${displayName} saved`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const setDefaultMutation = useMutation({
    mutationFn: () => runtimeProvidersApi.setDefault(row!.id),
    onSuccess: async () => {
      pushToast({ title: `${displayName} set as default`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => runtimeProvidersApi.disconnect(row!.id),
    onSuccess: async () => {
      setExpanded(false);
      pushToast({ title: `${displayName} disconnected`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const canSave = Boolean(row) || Boolean(apiKey.trim());
  const defaultSlug =
    row?.config.agentRuntimeSlug ?? DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER[providerId];

  return (
    <section className="rounded-lg border border-border p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 shrink-0 rounded-md border border-border bg-background p-2">
            <Icon className="h-6 w-6 text-muted-foreground" aria-hidden />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold">{displayName}</h2>
              {row?.isDefault ? (
                <Badge variant="secondary" className="gap-1">
                  <Star className="h-3 w-3" />
                  Default
                </Badge>
              ) : null}
              <Badge variant={status.variant}>{status.label}</Badge>
            </div>
            <p className="text-sm text-muted-foreground">{RUNTIME_PROVIDER_DESCRIPTIONS[providerId]}</p>
            {connected ? (
              <p className="text-xs text-muted-foreground">
                Runtime slug <span className="font-mono">{defaultSlug}</span>
                {" · "}
                Secret <span className="font-mono">{RUNTIME_PROVIDER_SECRET_KEYS[providerId]}</span>
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {connected && !row?.isDefault ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={setDefaultMutation.isPending}
              onClick={() => setDefaultMutation.mutate()}
            >
              Set default
            </Button>
          ) : null}
          {connected ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disconnectMutation.isPending}
              onClick={() => disconnectMutation.mutate()}
            >
              Disconnect
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
          >
            {connected ? (expanded ? "Hide" : "Manage") : expanded ? "Hide" : "Connect"}
            <ChevronDown
              className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="space-y-4 border-t border-border pt-5">
          <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
            <div>
              <label className="mb-1 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                <KeyRound className="h-3.5 w-3.5" />
                API key {row ? "(leave blank to keep current)" : ""}
              </label>
              <Input
                type="password"
                autoComplete="off"
                placeholder={row ? "••••••••" : "Enter API key"}
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Saved as company secret{" "}
              <code className="font-mono">{RUNTIME_PROVIDER_SECRET_KEYS[providerId]}</code>. Syncs
              RuntimeProviderPolicy to Phantom for agent execution BYOK (
              <code className="font-mono">purpose=agent_runtime</code>).
            </p>
            <Button
              size="sm"
              disabled={saveMutation.isPending || !canSave}
              onClick={() => saveMutation.mutate()}
            >
              {row ? "Update connection" : "Connect"}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function AgentRuntimeProvidersTab() {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();

  const providersQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.runtimeProviders.list(selectedCompanyId)
      : ["runtime-providers", "__disabled__"],
    queryFn: () => runtimeProvidersApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const providerById = useMemo(() => {
    const map = new Map<RuntimeProviderId, CompanyRuntimeProvider>();
    for (const row of providersQuery.data ?? []) {
      if ((RUNTIME_PROVIDER_IDS as readonly string[]).includes(row.provider)) {
        map.set(row.provider as RuntimeProviderId, row);
      }
    }
    return map;
  }, [providersQuery.data]);

  const providers = providersQuery.data ?? [];

  async function invalidateProviders() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.runtimeProviders.list(selectedCompanyId),
    });
  }

  if (!selectedCompanyId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Select a company to configure agent runtime providers.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Connect the AI runtime or subscription that executes agent work on Phantom — separate from
        model providers used for Board chat and inference routing.
      </p>
      {RUNTIME_PROVIDER_IDS.map((providerId) => (
        <RuntimeProviderCard
          key={providerId}
          companyId={selectedCompanyId}
          providerId={providerId}
          row={providerById.get(providerId)}
          makeDefaultOnConnect={providers.length === 0}
          onChanged={invalidateProviders}
        />
      ))}
    </div>
  );
}
