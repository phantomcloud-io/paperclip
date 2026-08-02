/**
 * Nest park-after-login — Access Browser Continue → supervisor park → envelope PUT.
 *
 * Reuses Access Browser Application JWT mint (`phantom-application-auth`):
 *   POST {phantomApiUrl}/v1/auth/application/token
 *   POST {phantomApiUrl}/v1/browser-profiles/{profileRef}/park
 *
 * ≠ revoke · ≠ readyForRealSite · ≠ hydrate-on-run.
 */

import type { Db } from "@paperclipai/db";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";

export type PhantomBrowserProfileParkResult =
  | {
      ok: true;
      profileId: string;
      customerId: number;
      parked: boolean;
      supervisorSessionStopped: boolean;
      supervisorStopNotNeeded: boolean;
      persistenceMode?: string;
      generationId?: string;
      blobStorageTargetId?: number;
    }
  | {
      ok: false;
      reason: "phantom_not_configured" | "phantom_park_error";
      detail?: string;
      status?: number;
    };

type NestParkBody = {
  profileId?: unknown;
  customerId?: unknown;
  parked?: unknown;
  supervisorSessionStopped?: unknown;
  supervisorStopNotNeeded?: unknown;
  persistenceMode?: unknown;
  generationId?: unknown;
  blobStorageTargetId?: unknown;
};

export async function attemptPhantomBrowserProfilePark(input: {
  db: Db;
  profileId: string;
}): Promise<PhantomBrowserProfileParkResult> {
  const profileId = input.profileId.trim();
  if (!profileId) {
    return { ok: false, reason: "phantom_park_error", detail: "profileId is required", status: 400 };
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
      reason: "phantom_park_error",
      detail: err instanceof Error ? err.message : "Phantom application auth failed",
      status: 502,
    };
  }

  const baseUrl = phantomApiBaseUrl(config);
  const url = `${baseUrl}/v1/browser-profiles/${encodeURIComponent(profileId)}/park`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-browser-profile-park",
      },
    });
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_park_error",
      detail: err instanceof Error ? err.message : "Phantom profile park request failed",
      status: 502,
    };
  }

  if (!response.ok) {
    let detail = `Phantom profile park failed with status ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string; code?: string };
      detail = errBody.message ?? errBody.error ?? errBody.code ?? detail;
    } catch {
      // keep status text
    }
    return {
      ok: false,
      reason: "phantom_park_error",
      detail,
      status: response.status,
    };
  }

  let body: NestParkBody;
  try {
    body = (await response.json()) as NestParkBody;
  } catch {
    return {
      ok: false,
      reason: "phantom_park_error",
      detail: "Phantom profile park returned non-JSON body",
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
      reason: "phantom_park_error",
      detail: "Phantom profile park missing customerId",
      status: 502,
    };
  }

  return {
    ok: true,
    profileId:
      typeof body.profileId === "string" && body.profileId.trim()
        ? body.profileId.trim()
        : profileId,
    customerId,
    parked: body.parked === true,
    supervisorSessionStopped: body.supervisorSessionStopped === true,
    supervisorStopNotNeeded: body.supervisorStopNotNeeded === true,
    ...(typeof body.persistenceMode === "string" && body.persistenceMode.trim()
      ? { persistenceMode: body.persistenceMode.trim() }
      : {}),
    ...(typeof body.generationId === "string" && body.generationId.trim()
      ? { generationId: body.generationId.trim() }
      : {}),
    ...(typeof body.blobStorageTargetId === "number" && Number.isFinite(body.blobStorageTargetId)
      ? { blobStorageTargetId: body.blobStorageTargetId }
      : {}),
  };
}
