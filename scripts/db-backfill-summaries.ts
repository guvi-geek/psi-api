/**
 * Adds the report list entry (`summaries`) of every stored report that has none:
 * `npm run db:backfill-summaries`. The server does the same at start and every
 * 10 minutes, so this is only needed to do it by hand.
 *
 * It only adds (`$setOnInsert`): an entry that exists is never changed, so it is
 * safe to run while servers are running, and safe to run again. It reads each
 * report's id, address and list fields, never the report text, and never deletes.
 *
 * With `--rewrite` (`npm run db:backfill-summaries -- --rewrite`) it also rewrites
 * every entry from its report: for entries an older server's re-analysis left with
 * an old score. Run that with no server re-analyzing, or a re-analysis that lands
 * between its read and its write is put back to the old score until run again.
 */
import 'dotenv/config';
import { closeMongo, connectMongo, find, getDBName, update } from '../src/db/mongo.js';
import { COLLECTIONS, fillMissingSummaries, type SummaryDoc } from '../src/db/mongo-store.js';

const BATCH = 200;

/** `$set` every entry from its report's list fields, a batch at a time in id order. */
async function rewriteAll(db: string): Promise<number> {
  let after = '';
  let written = 0;
  for (;;) {
    const batch = await find<SummaryDoc>(db, COLLECTIONS.reports, after ? { reportId: { $gt: after } } : {}, {
      projection: { _id: 0, reportId: 1, url: 1, summary: 1 },
      sort: { reportId: 1 },
      limit: BATCH,
    });
    if (batch.length === 0) return written;
    for (const report of batch) {
      if (!report.summary) continue;
      await update<SummaryDoc>(db, COLLECTIONS.summaries, { reportId: report.reportId }, report, { upsert: true });
      written += 1;
    }
    after = batch[batch.length - 1]!.reportId;
  }
}

async function main(): Promise<void> {
  await connectMongo();
  const db = getDBName();
  if (process.argv.includes('--rewrite')) {
    const written = await rewriteAll(db);
    console.log(`${db}.${COLLECTIONS.summaries}: ${written} report summar${written === 1 ? 'y' : 'ies'} rewritten from reports (upserts, nothing deleted)`);
    return;
  }
  const added = await fillMissingSummaries({ all: true, batch: BATCH });
  console.log(`${db}.${COLLECTIONS.summaries}: ${added} missing report summar${added === 1 ? 'y' : 'ies'} added (adds only, never overwrites or deletes)`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
