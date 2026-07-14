import type {
  CompanyModelProvider,
  ConnectModelProviderInput,
  ModelProviderId,
  UpdateModelProviderInput,
} from "@paperclipai/shared";
import { api } from "./client";

export const modelProvidersApi = {
  list: (companyId: string) =>
    api.get<CompanyModelProvider[]>(`/companies/${companyId}/model-providers`),

  connect: (companyId: string, data: ConnectModelProviderInput) =>
    api.post<CompanyModelProvider>(`/companies/${companyId}/model-providers`, data),

  update: (id: string, data: UpdateModelProviderInput) =>
    api.patch<CompanyModelProvider>(`/model-providers/${id}`, data),

  test: (id: string, apiKey?: string) =>
    api.post<ModelProviderTestResult>(
      `/model-providers/${id}/test`,
      apiKey ? { apiKey } : {},
    ),

  setDefault: (id: string) =>
    api.post<CompanyModelProvider>(`/model-providers/${id}/default`, {}),

  disconnect: (id: string) =>
    api.post<CompanyModelProvider>(`/model-providers/${id}/disconnect`, {}),
};

export type ModelProviderTestResult = {
  ok: boolean;
  message: string;
  detail?: Record<string, unknown>;
};

export type { ModelProviderId };
