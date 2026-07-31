import type { PluginContext } from "@paperclipai/plugin-sdk";


type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

export type BrowserViewerMintBody = {
  companyId: string;
  profileId: string;
  host: string;
  siteBindingIds: string[];
  publicBaseUrl?: string;
  /** Optional https start URL (siteLabel is separate). */
  startUrl?: string;
};

export type BrowserViewerResponse = {
  streamUrl: string | null;
  status: "ready" | "unavailable" | "session_inactive";
  expiresAt?: string;
  reason?: string;
};

function isConfigReady(
  config: PhantomPluginConfig | null | undefined,
): config is Required<
  Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
> {
  return Boolean(
    config?.phantomApiUrl?.trim()
      && config?.applicationClientId?.trim()
      && config?.applicationClientSecret?.trim(),
  );
}

function resolvePublicBaseUrl(override?: string): string | null {
  const candidate = override?.trim() || "";
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.hostname === "127.0.0.1") url.hostname = "localhost";
    return url.origin;
  } catch {
    return null;
  }
}

function reasonFromCode(
  code: "phantom_not_configured" | "phantom_viewer_not_available" | "phantom_viewer_error",
  _detail?: string,
): string {
  // User-facing only — never interpolate internal gateway names or HTTP details.
  switch (code) {
    case "phantom_not_configured":
      return "Live browser stream isn't set up on this workspace yet.";
    case "phantom_viewer_not_available":
      return "Live browser stream isn't available yet — you'll see it here when it's ready.";
    default:
      return "Couldn't start the live browser stream. Try again in a moment.";
  }
}

async function authenticateApplication(
  ctx: PluginContext,
  config: Required<
    Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
  >,
): Promise<string | { error: string }> {
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const response = await ctx.http.fetch(`${baseUrl}/v1/auth/application/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      clientId: config.applicationClientId,
      clientSecret: config.applicationClientSecret,
    }),
  });
  if (!response.ok) {
    return { error: `Phantom application auth failed with status ${response.status}` };
  }
  const body = (await response.json()) as { accessToken?: unknown };
  if (typeof body.accessToken !== "string" || !body.accessToken.trim()) {
    return { error: "Phantom application auth returned no accessToken" };
  }
  return body.accessToken.trim();
}

export async function mintBrowserSessionViewer(
  ctx: PluginContext,
  sessionId: string,
  body: BrowserViewerMintBody,
): Promise<BrowserViewerResponse> {
  const profileId = body.profileId?.trim();
  const host = body.host?.trim().toLowerCase();
  const siteBindingIds = body.siteBindingIds?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!profileId || !host || siteBindingIds.length === 0) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: "profileId, host, and siteBindingIds are required to mint a viewer.",
    };
  }

  const config = (await ctx.config.get()) as PhantomPluginConfig | null;
  if (!isConfigReady(config)) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_not_configured"),
    };
  }

  const tokenOrError = await authenticateApplication(ctx, config);
  if (typeof tokenOrError !== "string") {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_viewer_error", tokenOrError.error),
    };
  }

  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  let response: Response;
  try {
    response = await ctx.http.fetch(`${baseUrl}/v1/applications/${encodeURIComponent(config.applicationClientId)}/browser-sessions/viewer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenOrError}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-browser-viewer",
      },
      body: JSON.stringify({
        applicationId: config.applicationClientId,
        tenantId: body.companyId,
        sessionId,
        profileId,
        host,
        siteBindingIds,
        ...(body.startUrl?.trim() ? { startUrl: body.startUrl.trim() } : {}),
      }),
    });
  } catch (err) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode(
        "phantom_viewer_error",
        err instanceof Error ? err.message : "Phantom viewer request failed",
      ),
    };
  }

  if (response.status === 404 || response.status === 501 || response.status === 405) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_viewer_not_available", `Phantom viewer API returned ${response.status}`),
    };
  }

  if (!response.ok) {
    let detail = `Phantom viewer mint failed with status ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string };
      detail = errBody.message ?? errBody.error ?? detail;
    } catch {
      // ignore
    }
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_viewer_error", detail),
    };
  }

  let mintBody: { relayToken?: unknown; viewerToken?: unknown; expiresAt?: unknown };
  try {
    mintBody = (await response.json()) as typeof mintBody;
  } catch {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_viewer_error", "Phantom viewer mint returned non-JSON body"),
    };
  }

  const relayToken =
    typeof mintBody.relayToken === "string" && mintBody.relayToken.trim()
      ? mintBody.relayToken.trim()
      : typeof mintBody.viewerToken === "string" && mintBody.viewerToken.trim()
        ? mintBody.viewerToken.trim()
        : null;

  if (!relayToken) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: reasonFromCode("phantom_viewer_not_available", "Phantom viewer mint returned no relay token"),
    };
  }

  const publicBaseUrl = resolvePublicBaseUrl(body.publicBaseUrl);
  if (!publicBaseUrl) {
    return {
      streamUrl: null,
      status: "unavailable",
      reason: "Workspace public URL is not configured for stream relay.",
    };
  }

  const expiresAt =
    typeof mintBody.expiresAt === "string" && mintBody.expiresAt.trim()
      ? mintBody.expiresAt.trim()
      : new Date(Date.now() + 15 * 60 * 1000).toISOString();

  return {
    streamUrl: `${publicBaseUrl.replace(/\/+$/, "")}/api/browser-sessions/viewer/${encodeURIComponent(relayToken)}/stream`,
    status: "ready",
    expiresAt,
  };
}
