/**
 * PM2 cron runner: de-identify accounts deleted more than ACCOUNT_PURGE_DAYS (default 30) ago.
 *
 * Dry run unless ACCOUNT_PURGE_ENABLED=true, so a deploy (which re-runs every cron once) never deletes
 * anything until the flag is switched on deliberately. Processes at most ACCOUNT_PURGE_BATCH users per run.
 */
import { purgeDeletedAccounts, retryPendingFiles } from "../src/services/accountPurge.js";
import { disconnectDb } from "@xprtlink/shared/db/getClient.js";

const live = process.env.ACCOUNT_PURGE_ENABLED === "true";
const tag = () => `[cron:purge-deleted-accounts] ${new Date().toISOString()}`;

try {
  const result = await purgeDeletedAccounts({
    days: Number(process.env.ACCOUNT_PURGE_DAYS || 30),
    limit: Number(process.env.ACCOUNT_PURGE_BATCH || 100),
    dryRun: !live,
  });
  if (live) result.retriedFiles = await retryPendingFiles();
  console.log(`${tag()} →`, JSON.stringify(result));
  await disconnectDb();
  process.exit(0);
} catch (err) {
  console.error(`${tag()} failed:`, err.message);
  await disconnectDb().catch(() => {});
  process.exit(1);
}
