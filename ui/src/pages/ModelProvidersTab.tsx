import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDER_SECRET_KEYS,
  modelProviderDisplayName,
  type CompanyModelProvider,
  type ModelProviderId,
} from "@paperclipai/shared";
import { Brain, ChevronDown, Cloud, KeyRound, Sparkles, Star } from "lucide-react";
import { modelProvidersApi } from "@/api/modelProviders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";

const MODEL_PROVIDER_DESCRIPTIONS: Record<ModelProviderId, string> = {
  anthropic:
    "Powers Board chat and Conference Room facilitator streams with Anthropic models. Syncs ModelProviderPolicy to Phantom for inference BYOK.",
  openai:
    "Powers Board chat and Conference Room facilitator streams with OpenAI models. Syncs ModelProviderPolicy to Phantom for inference BYOK.",
  bedrock:
    "Powers Board chat and Conference Room facilitator streams with Amazon Bedrock models using your AWS credentials.",
};

function modelProviderIcon(providerId: ModelProviderId) {
  switch (providerId) {
    case "anthropic":
      return Sparkles;
    case "openai":
      return Brain;
    case "bedrock":
      return Cloud;
    default:
      return Sparkles;
  }
}

function statusLabel(row: CompanyModelProvider | undefined): {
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

type ModelProviderCardProps = {
  companyId: string;
  providerId: ModelProviderId;
  row: CompanyModelProvider | undefined;
  makeDefaultOnConnect: boolean;
  onChanged: () => Promise<void>;
};

function ModelProviderCard({
  companyId,
  providerId,
  row,
  makeDefaultOnConnect,
  onChanged,
}: ModelProviderCardProps) {
  const { pushToast } = useToast();
  const displayName = modelProviderDisplayName(providerId);
  const Icon = modelProviderIcon(providerId);
  const status = statusLabel(row);
  const connected = row?.status === "connected";
  const [expanded, setExpanded] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [awsRegion, setAwsRegion] = useState("");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");

  useEffect(() => {
    setApiKey("");
    setAwsAccessKeyId("");
    setAwsSecretAccessKey("");
    setDefaultModel(row?.config.defaultModel ?? "");
    setAwsRegion(row?.config.awsRegion ?? "");
  }, [providerId, row?.id, row?.config.defaultModel, row?.config.awsRegion]);

  const testMutation = useMutation({
    mutationFn: () => modelProvidersApi.test(row!.id),
    onSuccess: (result) =>
      pushToast({ title: result.message, tone: result.ok ? "success" : "error" }),
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedModel = defaultModel.trim() || undefined;

      if (providerId === "bedrock") {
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
        return modelProvidersApi.connect(companyId, {
          provider: "bedrock",
          ...bedrockPayload,
          awsRegion: bedrockPayload.awsRegion!,
          awsAccessKeyId: bedrockPayload.awsAccessKeyId!,
          awsSecretAccessKey: bedrockPayload.awsSecretAccessKey!,
          isDefault: makeDefaultOnConnect,
        });
      }

      const payload = { defaultModel: trimmedModel };
      if (row) {
        return modelProvidersApi.update(row.id, {
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          defaultModel: payload.defaultModel ?? null,
        });
      }
      return modelProvidersApi.connect(companyId, {
        provider: providerId,
        apiKey: apiKey.trim(),
        ...payload,
        isDefault: makeDefaultOnConnect,
      });
    },
    onSuccess: async (saved) => {
      setApiKey("");
      setAwsAccessKeyId("");
      setAwsSecretAccessKey("");
      setDefaultModel(saved.config.defaultModel ?? "");
      setAwsRegion(saved.config.awsRegion ?? "");
      pushToast({ title: `${displayName} saved`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const setDefaultMutation = useMutation({
    mutationFn: () => modelProvidersApi.setDefault(row!.id),
    onSuccess: async () => {
      pushToast({ title: `${displayName} set as default`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => modelProvidersApi.disconnect(row!.id),
    onSuccess: async () => {
      setExpanded(false);
      pushToast({ title: `${displayName} disconnected`, tone: "success" });
      await onChanged();
    },
    onError: (err: Error) => pushToast({ title: err.message, tone: "error" }),
  });

  const canSave =
    providerId === "bedrock"
      ? Boolean(row) ||
        (awsRegion.trim() && awsAccessKeyId.trim() && awsSecretAccessKey.trim())
      : Boolean(row) || Boolean(apiKey.trim());

  const configuredModel =
    row?.config.defaultModel?.trim() || DEFAULT_MODEL_BY_PROVIDER[providerId];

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
            <p className="text-sm text-muted-foreground">{MODEL_PROVIDER_DESCRIPTIONS[providerId]}</p>
            {connected ? (
              <p className="text-xs text-muted-foreground">
                Default model <span className="font-mono">{configuredModel}</span>
                {" · "}
                Secret <span className="font-mono">{MODEL_PROVIDER_SECRET_KEYS[providerId]}</span>
                {providerId === "bedrock" && row?.config.awsRegion ? (
                  <>
                    {" · "}
                    Region <span className="font-mono">{row.config.awsRegion}</span>
                  </>
                ) : null}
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
          {connected ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={testMutation.isPending}
              onClick={() => testMutation.mutate()}
            >
              {testMutation.isPending ? "Testing…" : "Test connection"}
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
                  placeholder={row ? "••••••••" : "sk-…"}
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
            <p className="text-xs text-muted-foreground">
              Saved as company secret{" "}
              <code className="font-mono">{MODEL_PROVIDER_SECRET_KEYS[providerId]}</code>. Syncs
              ModelProviderPolicy to Phantom for inference BYOK (
              <code className="font-mono">purpose=llm</code>).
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

export function ModelProvidersTab() {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();

  const providersQuery = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.modelProviders.list(selectedCompanyId)
      : ["model-providers", "__disabled__"],
    queryFn: () => modelProvidersApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const providers = providersQuery.data ?? [];

  const providerById = useMemo(() => {
    const map = new Map<ModelProviderId, CompanyModelProvider>();
    for (const row of providers) {
      if ((MODEL_PROVIDER_IDS as readonly string[]).includes(row.provider)) {
        map.set(row.provider as ModelProviderId, row);
      }
    }
    return map;
  }, [providers]);

  async function invalidateProviders() {
    if (!selectedCompanyId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.modelProviders.list(selectedCompanyId),
    });
  }

  if (!selectedCompanyId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Select a company to configure model providers.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Connect an LLM vendor for Board chat and the Conference Room facilitator stream. The default
        connected provider is used automatically.
      </p>
      {MODEL_PROVIDER_IDS.map((providerId) => (
        <ModelProviderCard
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
