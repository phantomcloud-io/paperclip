import type {
  CompanyRuntimeProvider,
  ConnectRuntimeProviderInput,
  RuntimeProviderId,
  UpdateRuntimeProviderInput,
} from "@paperclipai/shared";
import { api } from "./client";

export const runtimeProvidersApi = {
  list: (companyId: string) =>
    api.get<CompanyRuntimeProvider[]>(`/companies/${companyId}/runtime-providers`),

  connect: (companyId: string, data: ConnectRuntimeProviderInput) =>
    api.post<CompanyRuntimeProvider>(`/companies/${companyId}/runtime-providers`, data),

  update: (id: string, data: UpdateRuntimeProviderInput) =>
    api.patch<CompanyRuntimeProvider>(`/runtime-providers/${id}`, data),

  test: (id: string, apiKey?: string) =>
    api.post<RuntimeProviderTestResult>(
      `/runtime-providers/${id}/test`,
      apiKey ? { apiKey } : {},
    ),

  setDefault: (id: string) =>
    api.post<CompanyRuntimeProvider>(`/runtime-providers/${id}/default`, {}),

  disconnect: (id: string) =>
    api.post<CompanyRuntimeProvider>(`/runtime-providers/${id}/disconnect`, {}),
};

export type RuntimeProviderTestResult = {
  ok: boolean;
  message: string;
  detail?: Record<string, unknown>;
};

export type { RuntimeProviderId };
