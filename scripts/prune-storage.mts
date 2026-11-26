/**
 * Deletes stored files that no project, design, image or font refers to.
 * Shows what it would delete first; pass --yes to delete.
 *
 *   pnpm exec tsx scripts/prune-storage.mts          # list only
 *   pnpm exec tsx scripts/prune-storage.mts --yes    # delete
 *
 * Against a hosted database, set DATABASE_URL to that database first.
 */
import { loadConfig } from "@adengine/core/config";
import { connect } from "@adengine/db";
import { pruneOrphanedFiles } from "@adengine/engine";
import { PostgresStorage } from "@adengine/storage";

const config = loadConfig();
const handle = connect(config.databaseUrl);
const yes = process.argv.includes("--yes");
const result = await pruneOrphanedFiles({ db: handle.db, storage: new PostgresStorage(handle.db) }, { dryRun: !yes });
for (const k of result.orphaned) console.log(k);
console.log(yes ? `Deleted ${result.deleted} orphaned files.` : `${result.orphaned.length} orphaned files. Run with --yes to delete them.`);
await handle.close();
