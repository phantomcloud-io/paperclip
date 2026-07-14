import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER,
  RUNTIME_PROVIDER_IDS,
  RUNTIME_PROVIDER_SECRET_KEYS,
  runtimeProviderDisplayName,
  type CompanyRuntimeProvider,
  type RuntimeProviderId,
} from "@paperclipai/shared";
import {
  Bot,
  ChevronDown,
  KeyRound,
  MousePointer2,
  SquareTerminal,
  Star,
  Wind,
  type LucideIcon,
} from "lucide-react";
import { runtimeProvidersApi } from "@/api/runtimeProviders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Link } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";

// Model Providers tab path — mirrors aiProvidersTabHref("model-providers") in
// AiProviders.tsx, inlined to avoid a circular import (that page imports this tab).
const MODEL_PROVIDERS_HREF = "/company/settings/ai-providers/model-providers";

// Shape-A runtimes authenticate with their own product account, so they keep a
// real credential tile. Shape-B runtimes (Codex, Claude Code, …) broker their
// key from the connected Model Provider (CTO-001) and are intentionally excluded
// here — they remain selectable as executors in the agent runtime picker.
const SHAPE_A_CREDENTIAL_PROVIDER_IDS: readonly RuntimeProviderId[] = ["cursor"];

const RUNTIME_PROVIDER_DESCRIPTIONS: Partial<Record<RuntimeProviderId, string>> = {
  cursor:
    "Powers Cursor-based agent execution on Phantom. Used when agents run on the cursor-agent runtime with your company's subscription.",
};

// Shape-A runtimes that own their account but aren't wired up yet. Purely
// informational — no connect flow, no API calls. Add more entries here as they
// land; keep them Shape-A (own product account, not a brokered model key).
type ComingSoonRuntimeProvider = {
  id: string;
  name: string;
  description: string;
  icon: LucideIcon;
};

const COMING_SOON_RUNTIME_PROVIDERS: readonly ComingSoonRuntimeProvider[] = [
  {
    id: "windsurf",
    name: "Windsurf",
    description: "Codeium's agentic IDE runtime — authenticates with a Windsurf account.",
    icon: Wind,
  },
  {
    id: "devin",
    name: "Devin",
    description: "Cognition's autonomous engineer — authenticates with a Devin account.",
    icon: Bot,
  },
  {
    id: "replit_agent",
    name: "Replit Agent",
    description: "Replit's build-and-deploy agent — authenticates with a Replit account.",
    icon: SquareTerminal,
  },
];

function runtimeProviderIcon(providerId: RuntimeProviderId): LucideIcon {
  switch (providerId) {
    case "cursor":
      return MousePointer2;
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
  const apiKeyInputRef = useRef<HTMLInputElement>(null);

  const resetKeyInput = () => {
    if (apiKeyInputRef.current) apiKeyInputRef.current.value = "";
  };

  useEffect(() => {
    resetKeyInput();
  }, [providerId, row?.id]);

  const testMutation = useMutation({
    mutationFn: (apiKey?: string) => runtimeProvidersApi.test(row!.id, apiKey),
    onSuccess: (result) =>
      pushToast({ title: result.message, tone: result.ok ? "success" : "error" }),
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const saveMutation = useMutation({
    mutationFn: async (): Promise<{ keyUpdated: boolean }> => {
      // Read the live DOM value (uncontrolled input) so a password-manager
      // autofill is captured even when it does not fire React's onChange.
      const enteredKey = (apiKeyInputRef.current?.value ?? "").trim();
      if (row) {
        if (!enteredKey) {
          return { keyUpdated: false };
        }
        await runtimeProvidersApi.update(row.id, { apiKey: enteredKey });
        return { keyUpdated: true };
      }
      if (!enteredKey) {
        throw new Error("Enter an API key to connect.");
      }
      await runtimeProvidersApi.connect(companyId, {
        provider: providerId,
        apiKey: enteredKey,
        agentRuntimeSlug: DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER[providerId],
        isDefault: makeDefaultOnConnect,
      });
      return { keyUpdated: true };
    },
    onSuccess: async (result) => {
      resetKeyInput();
      pushToast(
        result.keyUpdated
          ? { title: `${displayName} saved`, tone: "success" }
          : { title: "No changes: API key left unchanged", tone: "info" },
      );
      await onChanged();
      // Validate the key we just stored so a bad key surfaces now, not at first run.
      if (row && result.keyUpdated) {
        testMutation.mutate(undefined);
      }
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
                ref={apiKeyInputRef}
                type="password"
                autoComplete="off"
                placeholder={row ? "••••••••" : "Enter API key"}
                defaultValue=""
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Saved as company secret{" "}
              <code className="font-mono">{RUNTIME_PROVIDER_SECRET_KEYS[providerId]}</code>. Syncs
              RuntimeProviderPolicy to Phantom for agent execution BYOK (
              <code className="font-mono">purpose=agent_runtime</code>).
            </p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                disabled={saveMutation.isPending}
                onClick={() => saveMutation.mutate()}
              >
                {row ? "Update connection" : "Connect"}
              </Button>
              {row ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={testMutation.isPending || saveMutation.isPending}
                  onClick={() => testMutation.mutate(undefined)}
                >
                  {testMutation.isPending ? "Testing…" : "Test connection"}
                </Button>
              ) : null}
            </div>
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

      {SHAPE_A_CREDENTIAL_PROVIDER_IDS.map((providerId) => (
        <RuntimeProviderCard
          key={providerId}
          companyId={selectedCompanyId}
          providerId={providerId}
          row={providerById.get(providerId)}
          makeDefaultOnConnect={providers.length === 0}
          onChanged={invalidateProviders}
        />
      ))}

      <div className="rounded-lg border border-dashed border-border bg-muted/20 p-4 text-sm text-muted-foreground">
        Looking for <span className="font-medium text-foreground">Codex</span> or{" "}
        <span className="font-medium text-foreground">Claude Code</span>? They use your OpenAI /
        Anthropic Model Provider connection — configure them under{" "}
        <Link
          to={MODEL_PROVIDERS_HREF}
          className="font-medium text-foreground underline underline-offset-4"
        >
          Model Providers
        </Link>
        . Both stay selectable as an agent's runtime.
      </div>

      <ComingSoonRuntimeProviders />
    </div>
  );
}

function ComingSoonRuntimeProviders() {
  return (
    <section className="space-y-3">
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">Coming soon</h3>
        <p className="text-xs text-muted-foreground">
          Additional runtimes that authenticate with their own product account.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {COMING_SOON_RUNTIME_PROVIDERS.map((provider) => {
          const Icon = provider.icon;
          return (
            <div
              key={provider.id}
              aria-disabled
              className="flex items-start gap-3 rounded-lg border border-border bg-muted/10 p-4 opacity-60"
            >
              <div className="mt-0.5 shrink-0 rounded-md border border-border bg-background p-2">
                <Icon className="h-5 w-5 text-muted-foreground" aria-hidden />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{provider.name}</span>
                  <Badge variant="outline">Coming soon</Badge>
                </div>
                <p className="text-xs text-muted-foreground">{provider.description}</p>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
