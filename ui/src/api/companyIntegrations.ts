import type {
  AgentIntegrationGrant,
  CompanyIntegration,
  GitHubConnectionTestResult,
  GitHubContentsPermission,
  GoogleDriveAccessLevel,
  GoogleDriveIntegrationConfig,
  GitHubInstallCompleteResult,
  GitHubIntegrationConfig,
  GitHubManifestCallbackResult,
  GitHubManifestStartResult,
  GitHubManualConfigureResult,
  GitHubPatConfigureResult,
  GoogleDriveOAuthStartResult,
} from "@paperclipai/shared";
import { api } from "./client";

export type GitHubManifestStartInput = {
  orgLogin?: string;
  githubHost?: string;
  contentsPermission?: GitHubContentsPermission;
};

export type GitHubManifestCallbackInput = {
  integrationId: string;
  code: string;
  state?: string;
};

export type GitHubInstallCompleteInput = {
  integrationId: string;
  installationId: string;
  repos?: string[];
  accountLogin?: string;
};

export type GitHubManualConfigureInput = {
  appId: string;
  installationId: string;
  privateKey: string;
  apiBaseUrl?: string;
  githubHost?: string;
  repos?: string[];
  clientId?: string;
  webhookSecret?: string;
  contentsPermission?: GitHubContentsPermission;
};

export type GoogleDriveOAuthStartInput = {
  clientId?: string;
  clientSecret?: string;
  driveAccess?: GoogleDriveAccessLevel;
  rootFolderId?: string;
};

export type GitHubPatConfigureInput = {
  token: string;
  githubHost?: string;
  contentsPermission?: GitHubContentsPermission;
};

export type SetAgentIntegrationGrantsInput = {
  grants: Array<{ agentId: string; allowed: boolean }>;
};

export type { GitHubIntegrationConfig, GoogleDriveIntegrationConfig };

export const companyIntegrationsApi = {
  list: (companyId: string) =>
    api.get<CompanyIntegration[]>(`/companies/${companyId}/integrations`),

  get: (companyId: string, integrationId: string) =>
    api.get<CompanyIntegration>(`/companies/${companyId}/integrations/${integrationId}`),

  disconnect: (companyId: string, integrationId: string) =>
    api.post<CompanyIntegration>(
      `/companies/${companyId}/integrations/${integrationId}/disconnect`,
      {},
    ),

  listGrants: (companyId: string, integrationId: string) =>
    api.get<AgentIntegrationGrant[]>(
      `/companies/${companyId}/integrations/${integrationId}/grants`,
    ),

  setGrants: (companyId: string, integrationId: string, input: SetAgentIntegrationGrantsInput) =>
    api.put<AgentIntegrationGrant[]>(
      `/companies/${companyId}/integrations/${integrationId}/grants`,
      input,
    ),

  startGitHubManifest: (companyId: string, input: GitHubManifestStartInput = {}) =>
    api.post<GitHubManifestStartResult>(
      `/companies/${companyId}/integrations/github/manifest/start`,
      input,
    ),

  completeGitHubManifestCallback: (companyId: string, input: GitHubManifestCallbackInput) =>
    api.post<GitHubManifestCallbackResult>(
      `/companies/${companyId}/integrations/github/manifest/callback`,
      input,
    ),

  completeGitHubInstall: (companyId: string, input: GitHubInstallCompleteInput) =>
    api.post<GitHubInstallCompleteResult>(
      `/companies/${companyId}/integrations/github/install/complete`,
      input,
    ),

  configureGitHubManual: (companyId: string, input: GitHubManualConfigureInput) =>
    api.post<GitHubManualConfigureResult>(
      `/companies/${companyId}/integrations/github/manual`,
      input,
    ),

  configureGitHubPat: (companyId: string, input: GitHubPatConfigureInput) =>
    api.post<GitHubPatConfigureResult>(
      `/companies/${companyId}/integrations/github/pat`,
      input,
    ),

  testGitHubConnection: (companyId: string, input?: { token?: string; githubHost?: string }) =>
    api.post<GitHubConnectionTestResult>(
      `/companies/${companyId}/integrations/github/test`,
      input ?? {},
    ),

  startGoogleDriveOAuth: (companyId: string, input: GoogleDriveOAuthStartInput = {}) =>
    api.post<GoogleDriveOAuthStartResult>(
      `/companies/${companyId}/integrations/google/oauth/start`,
      input,
    ),
};

/** Browser form POST required by GitHub App manifest flow. */
export function submitGitHubManifestForm(
  githubManifestUrl: string,
  manifest: Record<string, unknown>,
): void {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = githubManifestUrl;
  form.style.display = "none";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(manifest);
  form.appendChild(input);

  document.body.appendChild(form);
  form.submit();
}
