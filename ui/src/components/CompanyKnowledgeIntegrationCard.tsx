import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import type {
  CompanyIntegration,
  CompanyKnowledgeProbeResult,
  CompanyKnowledgeStorageType,
} from "@paperclipai/shared";
import { companyKnowledgeApi } from "@/api/companyKnowledge";
import { pluginsApi } from "@/api/plugins";
import { WikiRequirementBoxes } from "@/components/PluginLocalFolderPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/context/ToastContext";
import { formatDateTime } from "@/lib/utils";
import { queryKeys } from "@/lib/queryKeys";

const KNOWLEDGE_BASE_TITLE = "Knowledge Base";
const LLM_WIKI_PLUGIN_KEY = "paperclipai.plugin-llm-wiki";

type KnowledgeSourceOption = "github" | "blob";

type Props = {
  companyId: string;
  githubIntegration: CompanyIntegration | null;
  githubConnected: boolean;
};

function statusVariant(status: string): "default" | "secondary" | "outline" | "destructive" {
  if (status === "success") return "default";
  if (status === "running") return "secondary";
  if (status === "error") return "destructive";
  return "outline";
}

function storageLabel(type: CompanyKnowledgeStorageType, repo?: string | null): string {
  if (type === "github") {
    return repo?.trim() ? `GitHub · ${repo.trim()}` : "GitHub repo";
  }
  if (type === "local") {
    return "Local folder (dev)";
  }
  return type;
}

function formatSyncLabel(status: string): string {
  if (status === "success") return "Up to date";
  if (status === "running") return "Syncing…";
  if (status === "error") return "Sync failed";
  if (status === "idle") return "Not synced yet";
  return status;
}

function syncHealthLabel(
  status: string,
  chunkCount: number,
  lastSyncError: string | null | undefined,
): string {
  if (status === "running") return "Syncing";
  if (lastSyncError || status === "error") return "Error";
  if (status === "success" && chunkCount > 0) return "Healthy";
  if (status === "idle" || chunkCount === 0) return "Not synced";
  return formatSyncLabel(status);
}

function formatLastSynced(value: string | null | undefined): string {
  if (!value) return "Never";
  return formatDateTime(value);
}

function probeErrorTitle(message: string): string {
  if (message.includes("Could not resolve GitHub credentials")) {
    return "GitHub credentials unavailable";
  }
  if (message.includes("Connect GitHub integration first")) {
    return "GitHub integration required";
  }
  if (message.includes("not found") && message.includes("Root path")) {
    return "Root path not found";
  }
  if (message.includes("Branch")) {
    return "Branch not found";
  }
  if (message.includes("expected paths are missing")) {
    return "Wiki layout incomplete";
  }
  return "Connection check failed";
}

export function CompanyKnowledgeIntegrationCard({ companyId, githubIntegration, githubConnected }: Props) {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [sourceOption, setSourceOption] = useState<KnowledgeSourceOption>("github");
  const [selectedRepo, setSelectedRepo] = useState("");
  const [branch, setBranch] = useState("main");
  const [rootPath, setRootPath] = useState("");
  const [probeResult, setProbeResult] = useState<CompanyKnowledgeProbeResult | null>(null);
  const [probeMessage, setProbeMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const statusQuery = useQuery({
    queryKey: queryKeys.companyKnowledge.status(companyId),
    queryFn: () => companyKnowledgeApi.getStatus(companyId),
    enabled: !!companyId,
  });

  const pluginQuery = useQuery({
    queryKey: ["plugins", "by-key", LLM_WIKI_PLUGIN_KEY],
    queryFn: async () => {
      const plugins = await pluginsApi.list();
      return plugins.find((plugin) => plugin.pluginKey === LLM_WIKI_PLUGIN_KEY) ?? null;
    },
  });

  const wikiPlugin = pluginQuery.data;
  const wikiPluginReady = wikiPlugin?.status === "ready";
  const wikiDeclaration = useMemo(
    () => wikiPlugin?.manifestJson.localFolders?.find((folder) => folder.folderKey === "wiki-root") ?? null,
    [wikiPlugin?.manifestJson.localFolders],
  );
  const status = statusQuery.data;

  useEffect(() => {
    setProbeResult(null);
    setProbeMessage(null);
  }, [selectedRepo, branch, rootPath, sourceOption]);

  useEffect(() => {
    if (!status) return;
    if (status.storageType === "github") {
      setSourceOption("github");
      const github = status.storageConfig.github;
      if (github?.repo) setSelectedRepo(github.repo);
      if (github?.branch) setBranch(github.branch);
      if (github?.rootPath) setRootPath(github.rootPath);
    }
  }, [status?.storageType, status?.storageConfig.github]);

  const repos = useMemo(() => {
    const config = (githubIntegration?.config ?? {}) as { repos?: string[] };
    return config.repos ?? [];
  }, [githubIntegration?.config]);

  const readiness = status?.readiness;
  const canConfigureGitHub = Boolean(
    githubConnected &&
      githubIntegration &&
      wikiPluginReady &&
      selectedRepo.trim() &&
      (repos.length === 0 || repos.includes(selectedRepo.trim())),
  );

  const buildGitHubStorageConfig = () =>
    githubIntegration
      ? {
          github: {
            integrationId: githubIntegration.id,
            repo: selectedRepo.trim(),
            branch: branch.trim() || "main",
            rootPath: rootPath.trim() || undefined,
          },
        }
      : {};

  const saveConfigMutation = useMutation({
    mutationFn: () =>
      companyKnowledgeApi.updateConfig(companyId, {
        enabled: Boolean(probeResult?.ok),
        storageType: "github",
        storageConfig: buildGitHubStorageConfig(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.companyKnowledge.status(companyId) });
      if (probeResult?.ok) {
        setExpanded(false);
        pushToast({ title: `${KNOWLEDGE_BASE_TITLE} saved and connected`, tone: "success" });
      } else {
        pushToast({
          title: "Configuration saved",
          body: "Test connection to verify the wiki layout before syncing.",
          tone: "success",
        });
      }
    },
    onError: (error: Error) => {
      pushToast({ title: "Could not save configuration", body: error.message, tone: "error" });
    },
  });

  const probeMutation = useMutation({
    mutationFn: () => {
      if (!githubIntegration) {
        throw new Error("Connect GitHub integration first.");
      }
      return companyKnowledgeApi.probe(companyId, {
        storageType: "github",
        storageConfig: {
          github: {
            integrationId: githubIntegration.id,
            repo: selectedRepo.trim(),
            branch: branch.trim() || "main",
            rootPath: rootPath.trim() || undefined,
          },
        },
      });
    },
    onSuccess: (result) => {
      setProbeResult(result);
      if (result.ok) {
        setProbeMessage({
          tone: "success",
          text: `Connected to ${selectedRepo.trim()}@${result.branch}${
            result.commitSha ? ` (${result.commitSha.slice(0, 7)})` : ""
          }. Found ${result.markdownDocCount ?? 0} markdown documents.`,
        });
      } else {
        setProbeMessage({
          tone: "error",
          text: result.error ?? "Repository connection check failed.",
        });
      }
    },
    onError: (error: Error) => {
      setProbeResult(null);
      setProbeMessage({ tone: "error", text: error.message });
    },
  });

  const syncMutation = useMutation({
    mutationFn: () => companyKnowledgeApi.sync(companyId),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.companyKnowledge.status(companyId) });
      pushToast({
        title: result.skipped ? "Knowledge index unchanged" : "Knowledge sync complete",
        body: `${result.chunkCount} chunks indexed across ${result.docCount} documents`,
        tone: "success",
      });
    },
    onError: (error: Error) => {
      pushToast({ title: "Knowledge sync failed", body: error.message, tone: "error" });
    },
  });

  const disableMutation = useMutation({
    mutationFn: () => companyKnowledgeApi.updateConfig(companyId, { enabled: false }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.companyKnowledge.status(companyId) });
      setExpanded(false);
      pushToast({ title: `${KNOWLEDGE_BASE_TITLE} disabled`, tone: "success" });
    },
  });

  const busy =
    saveConfigMutation.isPending || probeMutation.isPending || syncMutation.isPending || disableMutation.isPending;

  const enabled = Boolean(status?.enabled);
  const statusBadge = enabled
    ? { label: "Enabled", variant: "default" as const }
    : { label: "Not enabled", variant: "outline" as const };

  return (
    <section className="rounded-lg border border-border p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 shrink-0 rounded-md border border-border bg-background p-2">
            <BookOpen className="h-6 w-6 text-muted-foreground" aria-hidden />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold">{KNOWLEDGE_BASE_TITLE}</h2>
              <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              Company wiki indexed for fast agent retrieval. Canonical content stays in your GitHub repo or blob storage;
              Paperclip stores only a bounded search index.
            </p>
            {enabled && status ? (
              <p className="text-xs text-muted-foreground">
                Last synced: {formatLastSynced(status.sync.lastSyncCompletedAt)} · Docs: {status.sync.docCount} ·
                Chunks: {status.sync.chunkCount} · Status:{" "}
                {syncHealthLabel(status.sync.status, status.sync.chunkCount, status.sync.lastSyncError)} · Last
                error: {status.sync.lastSyncError?.trim() || "none"}
              </p>
            ) : null}
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? "Hide" : enabled ? "Manage" : "Set up"}
          <ChevronDown className={`ml-1.5 h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
        </Button>
      </div>

      {statusQuery.isLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading status…
        </div>
      ) : null}

      {expanded && !wikiPlugin ? (
        <div className="rounded-md border border-amber-300/50 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
          {KNOWLEDGE_BASE_TITLE} is not available on this platform yet. Your platform administrator must enable it for hosted companies.
        </div>
      ) : null}

      {expanded && wikiPlugin && !wikiPluginReady ? (
        <div className="rounded-md border border-amber-300/50 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
          {KNOWLEDGE_BASE_TITLE} is temporarily unavailable. Contact your platform administrator.
        </div>
      ) : null}

      {expanded && enabled && status ? (
        <div className="grid gap-3 sm:grid-cols-3 text-sm border-t border-border pt-4">
          <div>
            <div className="text-muted-foreground">Source</div>
            <div className="font-medium">
              {storageLabel(status.storageType, status.storageConfig.github?.repo)}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Search index</div>
            <div className="font-medium">
              {status.sync.chunkCount} chunks
              <span className="text-muted-foreground font-normal">
                {" "}
                from {status.sync.docCount} {status.sync.docCount === 1 ? "document" : "documents"}
              </span>
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Last sync</div>
            <Badge variant={statusVariant(status.sync.status)}>{formatSyncLabel(status.sync.status)}</Badge>
          </div>
        </div>
      ) : null}

      {expanded && !enabled ? (
        <div className="space-y-4 border-t border-border pt-4">
          {!githubConnected ? (
            <div className="rounded-md border border-amber-300/50 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              Connect GitHub above first — {KNOWLEDGE_BASE_TITLE} reads markdown from a repo in your company&apos;s
              allowlist using that integration&apos;s credentials.
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Choose where canonical wiki markdown lives. Paperclip syncs from that source into a per-company search index.
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant={sourceOption === "github" ? "default" : "outline"}
              size="sm"
              onClick={() => setSourceOption("github")}
            >
              GitHub repo
            </Button>
            <Button
              type="button"
              variant={sourceOption === "blob" ? "default" : "outline"}
              size="sm"
              onClick={() => setSourceOption("blob")}
            >
              Blob storage
            </Button>
          </div>

          {sourceOption === "github" ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">Repository</span>
                  {repos.length > 0 ? (
                    <select
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      value={selectedRepo}
                      onChange={(event) => setSelectedRepo(event.currentTarget.value)}
                      disabled={!githubConnected}
                    >
                      <option value="">Select a repo</option>
                      {repos.map((repo) => (
                        <option key={repo} value={repo}>
                          {repo}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      value={selectedRepo}
                      onChange={(event) => setSelectedRepo(event.currentTarget.value)}
                      placeholder="owner/repo"
                      disabled={!githubConnected}
                    />
                  )}
                </label>
                <label className="space-y-1 text-sm">
                  <span className="text-muted-foreground">Branch</span>
                  <Input
                    value={branch}
                    onChange={(event) => setBranch(event.currentTarget.value)}
                    disabled={!githubConnected}
                  />
                </label>
                <label className="space-y-1 text-sm sm:col-span-2">
                  <span className="text-muted-foreground">Root path in repo (optional)</span>
                  <Input
                    value={rootPath}
                    onChange={(event) => setRootPath(event.currentTarget.value)}
                    placeholder="wiki/"
                    disabled={!githubConnected}
                  />
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                Wiki markdown lives in your repo (e.g. <code className="text-xs">wiki/</code>, <code className="text-xs">raw/</code>).
                Open it in Obsidian via Obsidian Git or any git client — Paperclip never stores the canonical files.
              </p>

              {wikiDeclaration ? (
                <WikiRequirementBoxes
                  requiredDirectories={
                    probeResult?.requiredDirectories ?? wikiDeclaration.requiredDirectories ?? []
                  }
                  requiredFiles={probeResult?.requiredFiles ?? wikiDeclaration.requiredFiles ?? []}
                  missingDirectories={
                    probeResult
                      ? probeResult.missingDirectories
                      : (wikiDeclaration.requiredDirectories ?? [])
                  }
                  missingFiles={
                    probeResult ? probeResult.missingFiles : (wikiDeclaration.requiredFiles ?? [])
                  }
                  inspectionUnavailable={!probeResult}
                  tone="subtle"
                />
              ) : null}

              {probeMessage ? (
                probeMessage.tone === "error" ? (
                  <div
                    className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
                    role="alert"
                  >
                    <p className="font-medium">{probeErrorTitle(probeMessage.text)}</p>
                    <p className="mt-1 text-destructive/90">{probeMessage.text}</p>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{probeMessage.text}</p>
                )
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-50"
                  disabled={busy || !canConfigureGitHub}
                  onClick={() => probeMutation.mutate()}
                >
                  {probeMutation.isPending ? "Testing…" : "Test connection"}
                </button>
                <Button
                  type="button"
                  disabled={busy || !canConfigureGitHub}
                  onClick={() => saveConfigMutation.mutate()}
                >
                  {saveConfigMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                  Save Knowledge Base
                </Button>
              </div>
            </div>
          ) : (
            <div className="rounded-md border border-border/70 px-4 py-3 text-sm text-muted-foreground">
              Blob storage for teams that keep wiki markdown in object storage (S3, GCS, R2, Azure) instead of git.
              Coming in a future release.
            </div>
          )}

        </div>
      ) : null}

      {expanded && enabled ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
          <Button
            type="button"
            variant="outline"
            disabled={busy || !readiness?.readyToSync}
            onClick={() => syncMutation.mutate()}
          >
            {syncMutation.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
            ) : (
              <RefreshCw className="h-4 w-4 mr-2" />
            )}
            Sync now
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => disableMutation.mutate()}>
            Disable
          </Button>
        </div>
      ) : null}

      {expanded && status?.sync.lastSyncError ? (
        <p className="text-sm text-destructive">{status.sync.lastSyncError}</p>
      ) : null}
    </section>
  );
}
