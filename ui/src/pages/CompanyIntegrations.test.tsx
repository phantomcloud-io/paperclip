// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyIntegrations } from "./CompanyIntegrations";

const listIntegrationsMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());
const listGrantsMock = vi.hoisted(() => vi.fn());
const setGrantsMock = vi.hoisted(() => vi.fn());
const startManifestMock = vi.hoisted(() => vi.fn());
const configureManualMock = vi.hoisted(() => vi.fn());
const disconnectMock = vi.hoisted(() => vi.fn());
const submitManifestFormMock = vi.hoisted(() => vi.fn());
const pushToastMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/companyIntegrations", () => ({
  companyIntegrationsApi: {
    list: (companyId: string) => listIntegrationsMock(companyId),
    listGrants: (companyId: string, integrationId: string) =>
      listGrantsMock(companyId, integrationId),
    setGrants: (companyId: string, integrationId: string, input: unknown) =>
      setGrantsMock(companyId, integrationId, input),
    startGitHubManifest: (companyId: string, input: unknown) =>
      startManifestMock(companyId, input),
    configureGitHubManual: (companyId: string, input: unknown) =>
      configureManualMock(companyId, input),
    disconnect: (companyId: string, integrationId: string) =>
      disconnectMock(companyId, integrationId),
  },
  submitGitHubManifestForm: (url: string, manifest: Record<string, unknown>) =>
    submitManifestFormMock(url, manifest),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (companyId: string) => listAgentsMock(companyId),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PHA" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: pushToastMock }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("CompanyIntegrations", () => {
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    listIntegrationsMock.mockResolvedValue([]);
    listAgentsMock.mockResolvedValue([]);
    listGrantsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  async function renderPage(search = "") {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/company/settings/integrations${search}`]}>
            <CompanyIntegrations />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    return root;
  }

  it("lists GitHub as not connected and offers create + manual paths", async () => {
    const root = await renderPage();

    expect(container.textContent).toContain("Integrations");
    expect(container.textContent).toContain("GitHub");
    expect(container.textContent).toContain("Not connected");
    expect(container.textContent).toContain("Create GitHub App");
    expect(container.textContent).toContain("Manually configure");
    expect(container.textContent).not.toContain("Agent allowlist");

    await act(async () => {
      root.unmount();
    });
  });

  it("starts the manifest flow when Create GitHub App is clicked", async () => {
    startManifestMock.mockResolvedValue({
      integration: { id: "int-1", provider: "github", status: "connected", config: {} },
      manifest: { name: "Paperclip" },
      githubManifestUrl: "https://github.com/settings/apps/new",
      state: "state-1",
    });

    const root = await renderPage();
    const button = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Create GitHub App"),
    );
    expect(button).toBeTruthy();

    await act(async () => {
      button!.click();
    });
    await flushReact();

    expect(startManifestMock).toHaveBeenCalledWith("company-1", {});
    expect(submitManifestFormMock).toHaveBeenCalledWith("https://github.com/settings/apps/new", {
      name: "Paperclip",
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("shows agent allowlist when GitHub is connected", async () => {
    listIntegrationsMock.mockResolvedValue([
      {
        id: "int-1",
        companyId: "company-1",
        provider: "github",
        status: "connected",
        externalRef: "12345",
        secretId: "secret-1",
        config: { phase: "connected", appSlug: "paperclip-app", accountLogin: "acme" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentialRef: {
          provider: "github",
          integrationId: "int-1",
          kind: "github_app_installation",
          externalRef: "12345",
        },
      },
    ]);
    listAgentsMock.mockResolvedValue([
      {
        id: "agent-1",
        name: "Repo Engineer",
        role: "engineer",
        urlKey: "repo-engineer",
        companyId: "company-1",
      },
    ]);
    listGrantsMock.mockResolvedValue([
      {
        id: "grant-1",
        agentId: "agent-1",
        companyIntegrationId: "int-1",
        allowed: true,
        createdAt: new Date().toISOString(),
      },
    ]);

    const root = await renderPage();
    await flushReact();

    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Agent allowlist");
    expect(container.textContent).toContain("Repo Engineer");
    expect(container.textContent).toContain("Allowed");
    expect(listGrantsMock).toHaveBeenCalledWith("company-1", "int-1");

    await act(async () => {
      root.unmount();
    });
  });
});
