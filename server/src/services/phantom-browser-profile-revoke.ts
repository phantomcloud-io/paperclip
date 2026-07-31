/**
 * Nest Lane D browser-profile revoke — Proxy Authorized Applications wire.
 *
 * Reuses Access Browser Application JWT mint (`phantom-application-auth`):
 *   POST {phantomApiUrl}/v1/auth/application/token
 *   POST {phantomApiUrl}/v1/browser-profiles/{profileRef}/revoke
 *
 * Residual: Nest returns supervisorSessionStopped:false until live Chromium stop.
 * ≠ readyForRealSite; ≠ full SEC-DEC-703.
 */

import type { Db } from "@paperclipai/db";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";

export type PhantomBrowserProfileRevokeResult =
  | {
      ok: true;
      profileId: string;
      customerId: number;
      revoked: true;
      hadLatestIndex?: boolean;
      blobDeleted?: boolean;
      materialsCleared?: number;
      viewerGrantsInvalidated?: number;
      /** Pass-through Nest honesty flag (contract §1). */
      supervisorSessionStopped: boolean;
      result?: "FULL" | "PARTIAL";
    }
  | {
      ok: false;
      reason: "phantom_not_configured" | "phantom_revoke_error";
      detail?: string;
      status?: number;
    };

type NestRevokeBody = {
  profileId?: unknown;
  customerId?: unknown;
  revoked?: unknown;
  hadLatestIndex?: unknown;
  blobDeleted?: unknown;
  materialsCleared?: unknown;
  viewerGrantsInvalidated?: unknown;
  supervisorSessionStopped?: unknown;
  /** Nest honesty flag: FULL vs PARTIAL revoke outcome. */
  result?: unknown;
};

export async function attemptPhantomBrowserProfileRevoke(input: {
  db: Db;
  profileId: string;
}): Promise<PhantomBrowserProfileRevokeResult> {
  const profileId = input.profileId.trim();
  if (!profileId) {
    return { ok: false, reason: "phantom_revoke_error", detail: "profileId is required", status: 400 };
  }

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
      reason: "phantom_revoke_error",
      detail: err instanceof Error ? err.message : "Phantom application auth failed",
      status: 502,
    };
  }

  const baseUrl = phantomApiBaseUrl(config);
  const url = `${baseUrl}/v1/browser-profiles/${encodeURIComponent(profileId)}/revoke`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-browser-profile-revoke",
      },
    });
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_revoke_error",
      detail: err instanceof Error ? err.message : "Phantom profile revoke request failed",
      status: 502,
    };
  }

  if (!response.ok) {
    let detail = `Phantom profile revoke failed with status ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string; code?: string };
      detail = errBody.message ?? errBody.error ?? errBody.code ?? detail;
    } catch {
      // keep status text
    }
    return {
      ok: false,
      reason: "phantom_revoke_error",
      detail,
      status: response.status,
    };
  }

  let body: NestRevokeBody;
  try {
    body = (await response.json()) as NestRevokeBody;
  } catch {
    return {
      ok: false,
      reason: "phantom_revoke_error",
      detail: "Phantom profile revoke returned non-JSON body",
      status: 502,
    };
  }

  if (body.revoked !== true) {
    return {
      ok: false,
      reason: "phantom_revoke_error",
      detail: "Phantom profile revoke did not confirm revoked:true",
      status: 502,
    };
  }

  const customerId =
    typeof body.customerId === "number" && Number.isFinite(body.customerId)
      ? body.customerId
      : undefined;
  if (customerId === undefined) {
    return {
      ok: false,
      reason: "phantom_revoke_error",
      detail: "Phantom profile revoke missing customerId",
      status: 502,
    };
  }

  const supervisorSessionStopped = body.supervisorSessionStopped === true;
  const resultFlag =
    body.result === "FULL" || body.result === "PARTIAL" ? body.result : undefined;

  return {
    ok: true,
    profileId: typeof body.profileId === "string" && body.profileId.trim() ? body.profileId.trim() : profileId,
    customerId,
    revoked: true,
    hadLatestIndex: typeof body.hadLatestIndex === "boolean" ? body.hadLatestIndex : undefined,
    blobDeleted: typeof body.blobDeleted === "boolean" ? body.blobDeleted : undefined,
    materialsCleared: typeof body.materialsCleared === "number" ? body.materialsCleared : undefined,
    viewerGrantsInvalidated:
      typeof body.viewerGrantsInvalidated === "number" ? body.viewerGrantsInvalidated : undefined,
    supervisorSessionStopped,
    ...(resultFlag ? { result: resultFlag } : {}),
  };
}
