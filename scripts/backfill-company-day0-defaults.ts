/**
 * Backfill day-0 Proxy defaults for personal companies.
 *
 * Ensures each active company has:
 *   - Proxy facilitator agent (internal role `ceo`)
 *   - Default room titled Proxy with Proxy seated as facilitator
 *   - Default project named Personal
 *
 * Local dogfood (embedded/PGlite or configured DATABASE_URL):
 *
 *   pnpm company-day0:backfill
 *
 * Specific company (e.g. BENA):
 *
 *   pnpm company-day0:backfill -- --company-id 672d8f2e-818f-4dc6-be40-5a1a0972891c
 *
 * Multiple companies:
 *
 *   pnpm company-day0:backfill -- --company-id <uuid> --company-id <uuid>
 *
 * Never prints secrets, API keys, or connection strings.
 */
import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { backfillCompanyDay0Defaults } from "../server/src/services/company-day0-defaults.js";

function parseCompanyIds(argv: string[]): string[] {
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--company-id") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--company-id requires a UUID value");
      }
      ids.push(value.trim());
      i += 1;
      continue;
    }
    if (arg.startsWith("--company-id=")) {
      ids.push(arg.slice("--company-id=".length).trim());
    }
  }
  return ids.filter(Boolean);
}

async function main() {
  const companyIds = parseCompanyIds(process.argv.slice(2));
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;

  const db = createDb(dbUrl);
  const stats = await backfillCompanyDay0Defaults(
    db,
    companyIds.length > 0 ? { companyIds } : undefined,
  );

  console.log(
    [
      "Company day-0 backfill complete:",
      `${stats.companiesScanned} scanned`,
      `${stats.companiesUpdated} updated`,
      `${stats.facilitatorsEnsured} facilitators ensured`,
      `${stats.roomsEnsured} rooms ensured`,
      `${stats.personalProjectsCreated} Personal projects created`,
    ].join(" "),
  );
  process.exit(0);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Company day-0 backfill failed: ${message}`);
  process.exit(1);
});
