/**
 * REAL Paperclip control-plane boot for the seam-1 composed harness.
 *
 * ── WHAT IS REAL (not stubbed) ───────────────────────────────────────────────
 *  • a REAL embedded Postgres (the patched `embedded-postgres`), migrated with
 *    the real drizzle migrations, exposed as a real drizzle `Db`.
 *  • the REAL secretService custody (AES-256-GCM) backed by that Postgres, keyed
 *    off a per-boot `PAPERCLIP_SECRETS_MASTER_KEY_FILE`.
 *  • the REAL request instrumentation sandwich that wraps the resolve route in
 *    production — the same modules, by import:
 *        express.json({ verify: captureRawBody })   // raw-body stash (a leak surface)
 *        app.use(httpLogger)                          // the real pino-http logger
 *        <internal routers>
 *        app.use(errorHandler)                        // the real error serializer
 *  • a REAL localhost TCP listener (`http.createServer(app).listen(0)`), so the
 *    Phantom↔Paperclip hop is a REAL HTTP call — never an in-process function
 *    call. `baseUrl` is what the broker (Build 3) targets.
 *
 * ── THE ONE DESIGNED-IN SEAM (Build 1 + Build 2 routes) ──────────────────────
 * The `/internal/provider-executions/*` (Build 1) and
 * `/internal/provider-connections/resolve` (Build 2) routers are NOT on `main`
 * (this worktree's base). Rather than import absent modules (a compile break),
 * the boot takes a `mountInternalRoutes(app, db)` hook. When Build 1/2 land on
 * this base, pass:
 *
 *   mountInternalRoutes: (app, db) => {
 *     app.use(PROVIDER_EXECUTIONS_BASE, providerExecutionsRoutes(db, { serviceAuth }));
 *     app.use("/internal/provider-connections", providerConnectionsResolveRoutes(db, { serviceAuth, assertion, ... }));
 *   }
 *
 * Absent the hook, the boot mounts a 501 "pending" placeholder on the internal
 * paths so the broker's REAL HTTP call still reaches a REAL listener and gets a
 * deterministic answer (never a silent 404). The real instrumentation sandwich
 * wraps whatever is mounted, so the leak-audit sees the real surfaces either way.
 *
 * Fidelity note: production also wraps these routes in the full `createApp`
 * global chain (trust-proxy, private-hostname guard, actorMiddleware). Those do
 * not participate in the resolve authorization decision (service-auth + assertion
 * do). A full-`createApp` boot is the drop-in maximum-fidelity upgrade; the
 * leak-audit's coverage is unchanged because the pino `logger` it hooks is a
 * process-wide singleton.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import {
  createDb,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type Db,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { errorHandler, httpLogger } from "../../../../middleware/index.js";
import {
  ASSERTION_VERIFIER_ENV,
  PROVIDER_CONNECTIONS_RESOLVE_PATH,
  PROVIDER_EXECUTIONS_BASE,
  SERVICE_KEYS_ENV,
} from "../contract.js";

export interface BootPaperclipOptions {
  /** Layer-1 service credential(s) placed in PROXY_INTERNAL_SERVICE_KEYS. */
  serviceKeys: string[];
  /** Layer-2 assertion verification material (public key only — Paperclip never signs). */
  assertion: {
    publicKeyPem: string;
    kid: string;
    alg: string;
    issuer: string;
  };
  /**
   * Wire the REAL Build-1/Build-2 routers when they exist on this base. Omit to
   * mount the 501 "pending" placeholder (the default for the scaffold).
   */
  mountInternalRoutes?: (app: Express, db: Db) => void;
}

export interface BootedPaperclip {
  baseUrl: string;
  db: Db;
  server: Server;
  close(): Promise<void>;
}

/** Probe embedded-Postgres support (harness `describe.skip`s when unavailable). */
export async function paperclipBootSupport(): Promise<{ supported: boolean; reason?: string }> {
  return getEmbeddedPostgresTestSupport();
}

const ENV_KEYS = [
  SERVICE_KEYS_ENV,
  "PAPERCLIP_SECRETS_MASTER_KEY_FILE",
  ASSERTION_VERIFIER_ENV.publicKeyPem,
  ASSERTION_VERIFIER_ENV.kid,
  ASSERTION_VERIFIER_ENV.alg,
  ASSERTION_VERIFIER_ENV.issuer,
] as const;

export async function bootPaperclip(options: BootPaperclipOptions): Promise<BootedPaperclip> {
  // --- process-local env (restored on close) ---
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "seam1-secrets-"));
  process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsDir, "master.key");
  process.env[SERVICE_KEYS_ENV] = options.serviceKeys.join(",");
  process.env[ASSERTION_VERIFIER_ENV.publicKeyPem] = options.assertion.publicKeyPem;
  process.env[ASSERTION_VERIFIER_ENV.kid] = options.assertion.kid;
  process.env[ASSERTION_VERIFIER_ENV.alg] = options.assertion.alg;
  process.env[ASSERTION_VERIFIER_ENV.issuer] = options.assertion.issuer;

  // --- real embedded pg + drizzle ---
  const tempDb: EmbeddedPostgresTestDatabase = await startEmbeddedPostgresTestDatabase("seam1-paperclip-");
  const db = createDb(tempDb.connectionString);

  // --- the REAL instrumentation sandwich ---
  const app = express();
  app.locals.paperclipDb = db;
  const captureRawBody = (req: Request, _res: Response, buf: Buffer) => {
    (req as unknown as { rawBody: Buffer }).rawBody = buf;
  };
  app.use(express.json({ verify: captureRawBody }));
  app.use(httpLogger);

  if (options.mountInternalRoutes) {
    options.mountInternalRoutes(app, db);
  } else {
    // Deterministic "not yet wired" placeholder — a REAL response over REAL HTTP.
    const pending = (_req: Request, res: Response) =>
      res.status(501).json({
        code: "NOT_IMPLEMENTED_ON_THIS_BASE",
        message: "Build 1/Build 2 internal routes are not mounted (pass mountInternalRoutes).",
      });
    app.use(PROVIDER_EXECUTIONS_BASE, pending);
    app.use("/internal/provider-connections", pending);
  }

  app.use(errorHandler as unknown as (err: unknown, req: Request, res: Response, next: NextFunction) => void);

  // --- REAL localhost listener ---
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    db,
    server,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      await tempDb.cleanup();
      rmSync(secretsDir, { recursive: true, force: true });
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    },
  };
}

/** Convenience: the fully-qualified resolve URL for the booted server. */
export function resolveUrl(baseUrl: string): string {
  return `${baseUrl}${PROVIDER_CONNECTIONS_RESOLVE_PATH}`;
}
