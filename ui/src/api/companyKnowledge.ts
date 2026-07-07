import type {
  CompanyKnowledgeConfigInput,
  CompanyKnowledgeProbeInput,
  CompanyKnowledgeProbeResult,
  CompanyKnowledgeRetrieveInput,
  CompanyKnowledgeRetrieveResult,
  CompanyKnowledgeStatus,
  CompanyKnowledgeSyncResult,
} from "@paperclipai/shared";
import { api } from "./client";

export const companyKnowledgeApi = {
  getStatus: (companyId: string) =>
    api.get<CompanyKnowledgeStatus>(`/companies/${companyId}/knowledge/status`),

  updateConfig: (companyId: string, input: CompanyKnowledgeConfigInput) =>
    api.put<CompanyKnowledgeStatus>(`/companies/${companyId}/knowledge/config`, input),

  sync: (companyId: string, input?: { spaceSlug?: string }) =>
    api.post<CompanyKnowledgeSyncResult>(`/companies/${companyId}/knowledge/sync`, input ?? {}),

  probe: (companyId: string, input: CompanyKnowledgeProbeInput) =>
    api.post<CompanyKnowledgeProbeResult>(`/companies/${companyId}/knowledge/probe`, input),

  retrieve: (companyId: string, input: CompanyKnowledgeRetrieveInput) =>
    api.post<CompanyKnowledgeRetrieveResult>(`/companies/${companyId}/knowledge/retrieve`, input),
};
