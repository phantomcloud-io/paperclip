// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyIntegrations } from "./CompanyIntegrations";

const listIntegrationsMock = vi.hoisted(() => vi.fn());
const startManifestMock = vi.hoisted(() => vi.fn());
const configureManualMock = vi.hoisted(() => vi.fn());
const disconnectMock = vi.hoisted(() => vi.fn());
const submitManifestFormMock = vi.hoisted(() => vi.fn());
const pushToastMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/companyIntegrations", () => ({
  companyIntegrationsApi: {
    list: (companyId: string) => listIntegrationsMock(companyId),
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

  async function expandSetupPanel() {
    const setupButton = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Set up" || el.getAttribute("aria-expanded") === "false",
    );
    await act(async () => {
      setupButton?.click();
    });
    await flushReact();
  }

  it("lists GitHub as not connected and offers organization, personal, and manual paths", async () => {
    const root = await renderPage();
    await expandSetupPanel();

    expect(container.textContent).toContain("Integrations");
    expect(container.textContent).toContain("GitHub");
    expect(container.textContent).toContain("Not connected");
    expect(container.textContent).toContain("How do you want to connect?");
    expect(container.textContent).toContain("Organization");
    expect(container.textContent).toContain("Personal account");
    expect(container.textContent).toContain("Manual configure");
    expect(container.textContent).toContain("Repository access");
    expect(container.textContent).toContain("Read only");
    expect(container.textContent).toContain("Read & write");
    expect(container.textContent).toContain("Create GitHub App for organization");
    expect(container.textContent).not.toContain("Agent allowlist");

    await act(async () => {
      root.unmount();
    });
  });

  it("starts the manifest flow for a personal account", async () => {
    startManifestMock.mockResolvedValue({
      integration: { id: "int-1", provider: "github", status: "connected", config: {} },
      manifest: { name: "Paperclip" },
      githubManifestUrl: "https://github.com/settings/apps/new",
      state: "state-1",
    });

    const root = await renderPage();
    await expandSetupPanel();

    const personalCard = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes("Personal account"),
    );
    expect(personalCard).toBeTruthy();
    await act(async () => {
      (personalCard as HTMLButtonElement).click();
    });
    await flushReact();

    const button = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Create GitHub App for personal account"),
    );
    expect(button).toBeTruthy();

    await act(async () => {
      button!.click();
    });
    await flushReact();

    expect(startManifestMock).toHaveBeenCalledWith("company-1", {
      contentsPermission: "read",
    });
    expect(submitManifestFormMock).toHaveBeenCalledWith("https://github.com/settings/apps/new", {
      name: "Paperclip",
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("starts the manifest flow with write access when selected", async () => {
    startManifestMock.mockResolvedValue({
      integration: { id: "int-1", provider: "github", status: "connected", config: {} },
      manifest: { name: "Paperclip", default_permissions: { contents: "write" } },
      githubManifestUrl: "https://github.com/settings/apps/new",
      state: "state-1",
    });

    const root = await renderPage();
    await expandSetupPanel();

    const writeCard = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes("Read & write"),
    );
    expect(writeCard).toBeTruthy();
    await act(async () => {
      (writeCard as HTMLButtonElement).click();
    });

    const personalCard = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes("Personal account"),
    );
    await act(async () => {
      (personalCard as HTMLButtonElement).click();
    });
    await flushReact();

    const button = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Create GitHub App for personal account"),
    );
    await act(async () => {
      button!.click();
    });
    await flushReact();

    expect(startManifestMock).toHaveBeenCalledWith("company-1", {
      contentsPermission: "write",
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("starts the manifest flow for an organization when login is provided", async () => {
    startManifestMock.mockResolvedValue({
      integration: { id: "int-1", provider: "github", status: "connected", config: {} },
      manifest: { name: "Paperclip" },
      githubManifestUrl: "https://github.com/organizations/acme/settings/apps/new",
      state: "state-1",
    });

    const root = await renderPage();
    await expandSetupPanel();

    const orgInput = container.querySelector(
      'input[placeholder="my-org"]',
    ) as HTMLInputElement | null;
    expect(orgInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(orgInput, "acme");
      orgInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushReact();

    const button = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Create GitHub App for organization"),
    );
    expect(button).toBeTruthy();
    expect((button as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      button!.click();
    });
    await flushReact();

    expect(startManifestMock).toHaveBeenCalledWith("company-1", {
      orgLogin: "acme",
      contentsPermission: "read",
    });
    expect(submitManifestFormMock).toHaveBeenCalledWith(
      "https://github.com/organizations/acme/settings/apps/new",
      { name: "Paperclip" },
    );

    await act(async () => {
      root.unmount();
    });
  });

  it("shows connected status without an agent allowlist", async () => {
    listIntegrationsMock.mockResolvedValue([
      {
        id: "int-1",
        companyId: "company-1",
        provider: "github",
        status: "connected",
        externalRef: "12345",
        secretId: "secret-1",
        config: {
          phase: "connected",
          appSlug: "paperclip-app",
          accountLogin: "acme",
          contentsPermission: "read",
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentialRef: {
          provider: "github",
          integrationId: "int-1",
          kind: "github_app_installation",
          externalRef: "12345",
          purpose: "git",
        },
      },
    ]);

    const root = await renderPage();
    await flushReact();

    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("All agents can use connected integrations");
    expect(container.textContent).toContain("Read only");
    expect(container.textContent).not.toContain("Agent allowlist");
    expect(container.textContent).not.toContain("Allowed");

    await act(async () => {
      root.unmount();
    });
  });
});
