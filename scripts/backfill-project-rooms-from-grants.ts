import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { backfillProjectRoomsFromGrants } from "../server/src/services/conference-rooms.js";

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;

  const db = createDb(dbUrl);
  const stats = await backfillProjectRoomsFromGrants(db);
  console.log(
    `Project room backfill complete: ${stats.roomsCreated} room(s) created across ${stats.projectsScanned} grant-linked project(s).`,
  );
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Project room backfill failed: ${message}`);
  process.exitCode = 1;
});
