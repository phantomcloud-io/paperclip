import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDER_SECRET_KEYS,
  modelProviderDisplayName,
  type CompanyModelProvider,
  type ModelProviderId,
} from "@paperclipai/shared";
import { Cpu, KeyRound, Star } from "lucide-react";
import { modelProvidersApi } from "@/api/modelProviders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

function statusVariant(status: string): "default" | "secondary" | "outline" | "destructive" {
  if (status === "connected") return "default";
  if (status === "error") return "destructive";
  return "outline";
}

export function ModelProviders() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [activeProvider, setActiveProvider] = useState<ModelProviderId>("anthropic");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [awsRegion, setAwsRegion] = useState("");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");

  useEffect(() => {
    setBreadcrumbs([{ label: "Model Providers" }]);
  }, [setBreadcrumbs]);

  const providersQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.modelProviders.list(selectedCompanyId)
      : ["model-providers", "__disabled__"],
    queryFn: () => modelProvidersApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const providers = providersQuery.data ?? [];
  const providersRef = useRef(providers);
  providersRef.current = providers;

  const providerById = useMemo(
    () => new Map(providers.map((row) => [row.provider, row] as const)),
    [providers],
  );

  useEffect(() => {
    const row = providersRef.current.find((entry) => entry.provider === activeProvider);
    setApiKey("");
    setAwsAccessKeyId("");
    setAwsSecretAccessKey("");
    setDefaultModel(row?.config.defaultModel ?? "");
    setAwsRegion(row?.config.awsRegion ?? "");
  }, [activeProvider, selectedCompanyId]);

  useEffect(() => {
    if (!providersQuery.isSuccess) return;
    const row = providers.find((entry) => entry.provider === activeProvider);
    if (!row) return;
    setDefaultModel((current) => current || row.config.defaultModel || "");
    setAwsRegion((current) => current || row.config.awsRegion || "");
  }, [providersQuery.isSuccess, providersQuery.data, activeProvider]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const row = providerById.get(activeProvider);
      const trimmedModel = defaultModel.trim() || undefined;

      if (activeProvider === "bedrock") {
        const bedrockPayload = {
          defaultModel: trimmedModel,
          awsRegion: awsRegion.trim() || undefined,
          awsAccessKeyId: awsAccessKeyId.trim() || undefined,
          awsSecretAccessKey: awsSecretAccessKey.trim() || undefined,
        };
        if (row) {
          return modelProvidersApi.update(row.id, {
            defaultModel: trimmedModel ?? null,
            awsRegion: bedrockPayload.awsRegion ?? null,
            ...(bedrockPayload.awsAccessKeyId
              ? { awsAccessKeyId: bedrockPayload.awsAccessKeyId }
              : {}),
            ...(bedrockPayload.awsSecretAccessKey
              ? { awsSecretAccessKey: bedrockPayload.awsSecretAccessKey }
              : {}),
          });
        }
        return modelProvidersApi.connect(selectedCompanyId!, {
          provider: "bedrock",
          ...bedrockPayload,
          awsRegion: bedrockPayload.awsRegion!,
          awsAccessKeyId: bedrockPayload.awsAccessKeyId!,
          awsSecretAccessKey: bedrockPayload.awsSecretAccessKey!,
          isDefault: providers.length === 0,
        });
      }

      const payload = { defaultModel: trimmedModel };
      if (row) {
        return modelProvidersApi.update(row.id, {
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          defaultModel: payload.defaultModel ?? null,
        });
      }
      return modelProvidersApi.connect(selectedCompanyId!, {
        provider: activeProvider,
        apiKey: apiKey.trim(),
        ...payload,
        isDefault: providers.length === 0,
      });
    },
    onSuccess: async (saved) => {
      setApiKey("");
      setAwsAccessKeyId("");
      setAwsSecretAccessKey("");
      setDefaultModel(saved.config.defaultModel ?? "");
      setAwsRegion(saved.config.awsRegion ?? "");
      pushToast({ title: `${modelProviderDisplayName(activeProvider)} saved` });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.modelProviders.list(selectedCompanyId!),
      });
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const setDefaultMutation = useMutation({
    mutationFn: (id: string) => modelProvidersApi.setDefault(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.modelProviders.list(selectedCompanyId!),
      });
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: (id: string) => modelProvidersApi.disconnect(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.modelProviders.list(selectedCompanyId!),
      });
    },
  });

  const activeRow = providerById.get(activeProvider);
  const canSave =
    activeProvider === "bedrock"
      ? Boolean(activeRow) ||
        (awsRegion.trim() && awsAccessKeyId.trim() && awsSecretAccessKey.trim())
      : Boolean(activeRow) || Boolean(apiKey.trim());

  if (!selectedCompanyId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Select a company to configure model providers.
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6">
      <header className="space-y-2">
        <div className="flex items-center gap-2">
          <Cpu className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Model Providers</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          LLM API keys for the Conference Room fast lane. Keys are stored as company secrets with
          fixed names (e.g. <code className="text-xs">{MODEL_PROVIDER_SECRET_KEYS.anthropic}</code>)
          so board chat can resolve them predictably. This takes priority over the local{" "}
          <code className="text-xs">claude</code> CLI when a default provider is connected.
        </p>
      </header>

      <div className="space-y-4">
        {MODEL_PROVIDER_IDS.map((providerId) => {
          const row = providerById.get(providerId) as CompanyModelProvider | undefined;
          const isActive = activeProvider === providerId;
          return (
            <section
              key={providerId}
              className={cn(
                "rounded-lg border border-border bg-card p-4",
                isActive && "ring-1 ring-ring",
              )}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold">{modelProviderDisplayName(providerId)}</h2>
                  {row?.isDefault ? (
                    <Badge variant="secondary" className="gap-1">
                      <Star className="h-3 w-3" />
                      Default
                    </Badge>
                  ) : null}
                  {row ? (
                    <Badge variant={statusVariant(row.status)}>{row.status}</Badge>
                  ) : (
                    <Badge variant="outline">Not connected</Badge>
                  )}
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => setActiveProvider(providerId)}>
                    {isActive ? "Selected" : "Configure"}
                  </Button>
                  {row && row.status === "connected" && !row.isDefault ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={setDefaultMutation.isPending}
                      onClick={() => setDefaultMutation.mutate(row.id)}
                    >
                      Set default
                    </Button>
                  ) : null}
                  {row && row.status === "connected" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={disconnectMutation.isPending}
                      onClick={() => disconnectMutation.mutate(row.id)}
                    >
                      Disconnect
                    </Button>
                  ) : null}
                </div>
              </div>

              {isActive ? (
                <div className="space-y-3 border-t border-border pt-3">
                  {providerId === "cursor" ? (
                    <p className="text-xs text-amber-600 dark:text-amber-400">
                      Cursor&apos;s public API does not support chat completions. Conference Room and
                      Board chat use Anthropic, OpenAI, or Bedrock — set one of those as default.
                    </p>
                  ) : null}
                  {providerId === "bedrock" ? (
                    <>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-muted-foreground">
                          AWS region
                        </label>
                        <Input
                          placeholder="us-east-1"
                          value={awsRegion}
                          onChange={(event) => setAwsRegion(event.target.value)}
                        />
                      </div>
                      <div>
                        <label className="mb-1 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                          <KeyRound className="h-3.5 w-3.5" />
                          Access key ID {row ? "(leave blank to keep current)" : ""}
                        </label>
                        <Input
                          type="password"
                          autoComplete="off"
                          placeholder={row ? "••••••••" : "AKIA…"}
                          value={awsAccessKeyId}
                          onChange={(event) => setAwsAccessKeyId(event.target.value)}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-muted-foreground">
                          Secret access key {row ? "(leave blank to keep current)" : ""}
                        </label>
                        <Input
                          type="password"
                          autoComplete="off"
                          placeholder={row ? "••••••••" : ""}
                          value={awsSecretAccessKey}
                          onChange={(event) => setAwsSecretAccessKey(event.target.value)}
                        />
                      </div>
                    </>
                  ) : (
                    <div>
                      <label className="mb-1 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                        <KeyRound className="h-3.5 w-3.5" />
                        API key {row ? "(leave blank to keep current)" : ""}
                      </label>
                      <Input
                        type="password"
                        autoComplete="off"
                        placeholder={
                          row
                            ? "••••••••"
                            : providerId === "cursor"
                              ? "crsr_…"
                              : "sk-…"
                        }
                        value={apiKey}
                        onChange={(event) => setApiKey(event.target.value)}
                      />
                    </div>
                  )}
                  <div>
                    <label className="mb-1 block text-xs font-medium text-muted-foreground">
                      Default model
                    </label>
                    <Input
                      placeholder={DEFAULT_MODEL_BY_PROVIDER[providerId]}
                      value={defaultModel}
                      onChange={(event) => setDefaultModel(event.target.value)}
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      Optional. Leave blank to use the built-in default (placeholder above).
                    </p>
                  </div>
                  <Button
                    size="sm"
                    disabled={saveMutation.isPending || !canSave}
                    onClick={() => saveMutation.mutate()}
                  >
                    {activeRow ? "Update connection" : "Connect"}
                  </Button>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
