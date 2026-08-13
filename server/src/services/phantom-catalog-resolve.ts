/**
 * Track C2 — Paperclip → Phantom Application Catalog resolve client.
 *
 * Calls POST /v1/applications/{id}/catalog/resolve with Application JWT.
 * Never invents site-binding or host shortcuts on failure.
 */

import type { Db } from "@paperclipai/db";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
  phantomApplicationId,
} from "./phantom-application-auth.js";

export type CatalogResolveApplicationHint = {
  primitiveId?: string;
  displayName?: string;
  authorizedApplicationId?: string;
};

export type CatalogResolveRequest = {
  application: CatalogResolveApplicationHint;
  requiredCapabilityClasses: string[];
  operationHint?: string;
  /** Paperclip company UUID — audit only; Nest derives customerId from JWT. */
  tenantId: string;
};

export type CatalogResolveResult =
  | {
      status: "resolved";
      application: Record<string, unknown>;
    }
  | {
      status: "unresolved";
      code: string;
      message: string;
      candidates?: unknown[];
    };

export type CatalogResolveClientResult =
  | { ok: true; result: CatalogResolveResult }
  | {
      ok: false;
      reason:
        | "phantom_not_configured"
        | "phantom_catalog_resolve_error"
        | "phantom_catalog_resolve_unavailable";
      detail?: string;
    };

export type CatalogResolveFn = (
  input: CatalogResolveRequest & { db: Db; companyId: string },
) => Promise<CatalogResolveClientResult>;

export async function attemptPhantomCatalogResolve(
  input: CatalogResolveRequest & { db: Db; companyId: string },
): Promise<CatalogResolveClientResult> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    return { ok: false, reason: "phantom_not_configured" };
  }

  let token: string;
  try {
    token = await authenticatePhantomApplicationClient(config);
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_catalog_resolve_error",
      detail: err instanceof Error ? err.message : "Phantom application auth failed",
    };
  }

  const baseUrl = phantomApiBaseUrl(config);
  const applicationId = phantomApplicationId(config);
  const body = {
    tenantId: input.tenantId,
    application: input.application,
    requiredCapabilityClasses: input.requiredCapabilityClasses,
    operationHint: input.operationHint,
  };

  let response: Response;
  try {
    response = await fetch(
      `${baseUrl}/v1/applications/${encodeURIComponent(applicationId)}/catalog/resolve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Phantom-Source": "paperclip-catalog-resolve",
        },
        body: JSON.stringify(body),
      },
    );
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_catalog_resolve_unavailable",
      detail: err instanceof Error ? err.message : "fetch failed",
    };
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: "phantom_catalog_resolve_error",
      detail: `HTTP ${response.status}: ${typeof payload === "object" && payload && "message" in payload ? String((payload as { message: unknown }).message) : response.statusText}`,
    };
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    !("status" in payload) ||
    ((payload as { status: unknown }).status !== "resolved" &&
      (payload as { status: unknown }).status !== "unresolved")
  ) {
    return {
      ok: false,
      reason: "phantom_catalog_resolve_error",
      detail: "unexpected catalog resolve response shape",
    };
  }

  return { ok: true, result: payload as CatalogResolveResult };
}
