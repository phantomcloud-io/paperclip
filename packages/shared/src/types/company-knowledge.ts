export type CompanyKnowledgeStorageType = "local" | "github";

export interface CompanyKnowledgeReadinessCheck {
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
}

export interface CompanyKnowledgeWikiRootReadiness {
  folderKey: string;
  configured: boolean;
  healthy: boolean;
  path: string | null;
  readable: boolean;
  writable: boolean;
  missingDirectories: string[];
  missingFiles: string[];
  problems: Array<{ code: string; message: string; path?: string }>;
  markdownDocCount: number | null;
}

export interface CompanyKnowledgeGitHubReadiness {
  integrationConnected: boolean;
  integrationId: string | null;
  repos: string[];
}

export interface CompanyKnowledgeReadiness {
  pluginInstalled: boolean;
  pluginId: string | null;
  wikiRoot: CompanyKnowledgeWikiRootReadiness | null;
  github: CompanyKnowledgeGitHubReadiness | null;
  checks: CompanyKnowledgeReadinessCheck[];
  readyToEnableLocal: boolean;
  readyToEnableGitHub: boolean;
  readyToSync: boolean;
}

export interface CompanyKnowledgeGitHubStorageConfig {
  integrationId: string;
  repo: string;
  branch?: string;
  rootPath?: string;
}

export interface CompanyKnowledgeStorageConfig {
  github?: CompanyKnowledgeGitHubStorageConfig;
}

export type CompanyKnowledgeUpkeep = "active" | "paused";

export interface CompanyKnowledgeStatus {
  companyId: string;
  wikiId: string;
  enabled: boolean;
  storageType: CompanyKnowledgeStorageType;
  storageConfig: CompanyKnowledgeStorageConfig;
  indexVersion: number;
  sync: {
    status: string;
    sourceFingerprint: string | null;
    lastSyncStartedAt: string | null;
    lastSyncCompletedAt: string | null;
    lastSyncError: string | null;
    docCount: number;
    chunkCount: number;
    indexBytesEstimate: number;
    syncDurationMs: number | null;
  };
  quotas: {
    maxPages: number;
    maxChunks: number;
    maxChunkBytes: number;
    utilizationPercent: number;
  };
  readiness: CompanyKnowledgeReadiness;
  /** Capability staffing for automatic knowledge upkeep (Wiki Maintainer + routines). */
  staffing?: {
    upkeep?: CompanyKnowledgeUpkeep;
    applied?: boolean;
    skippedReason?: "storage_not_usable" | "plugin_not_installed" | "agent_not_active";
    agentId?: string | null;
    agentStatus?: string | null;
  };
}

export interface CompanyKnowledgeConfigInput {
  enabled?: boolean;
  storageType?: CompanyKnowledgeStorageType;
  storageConfig?: CompanyKnowledgeStorageConfig;
}

export interface CompanyKnowledgeRetrieveInput {
  query: string;
  spaceSlug?: string;
  limit?: number;
  agentId?: string;
}

export interface CompanyKnowledgeChunk {
  chunkId: string;
  path: string;
  title: string | null;
  text: string;
  score: number;
  sourceType: string;
}

export interface CompanyKnowledgeRetrieveResult {
  companyId: string;
  wikiId: string;
  indexVersion: number;
  query: string;
  chunks: CompanyKnowledgeChunk[];
  citations: Array<{ path: string; chunkId: string }>;
}

export interface CompanyKnowledgeSyncResult {
  companyId: string;
  wikiId: string;
  indexVersion: number;
  status: string;
  sourceFingerprint: string | null;
  docCount: number;
  chunkCount: number;
  indexBytesEstimate: number;
  syncDurationMs: number;
  skipped?: boolean;
  error?: string | null;
}

export interface CompanyKnowledgeProbeInput {
  storageType: "github";
  storageConfig: {
    github: CompanyKnowledgeGitHubStorageConfig;
  };
}

export interface CompanyKnowledgeProbeResult {
  ok: boolean;
  connected: boolean;
  repoAccessible: boolean;
  branch: string;
  commitSha: string | null;
  requiredDirectories: string[];
  requiredFiles: string[];
  missingDirectories: string[];
  missingFiles: string[];
  markdownDocCount: number | null;
  checkedRootPath?: string | null;
  rootPathFound?: boolean;
  error?: string;
}
