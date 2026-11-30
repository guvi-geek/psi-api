/**
 * The one-time tool that fills the `summaries` collection (#3) for reports
 * stored before it existed: `npm run db:backfill-summaries`. Run it after
 * `npm run db:indexes` and before the server first lists from summaries.
 *
 * It reads each report's id, address and list fields (never the report text),
 * a batch at a time in id order, and upserts them. It never deletes, so it is
 * safe to run again: a report already in summaries is written the same.
 */
import 'dotenv/config';
import { closeMongo, connectMongo, find, getDBName, update } from '../src/db/mongo.js';
import { COLLECTIONS } from '../src/db/mongo-store.js';
import type { ReportSummary } from '../src/report-store.js';

const BATCH = 200;

interface ListedReport {
  reportId: string;
  url: string;
  summary: ReportSummary;
}

async function main(): Promise<void> {
  await connectMongo();
  const db = getDBName();
  let after = '';
  let written = 0;
  for (;;) {
    const batch = await find<ListedReport>(db, COLLECTIONS.reports, after ? { reportId: { $gt: after } } : {}, {
      projection: { reportId: 1, url: 1, summary: 1 },
      sort: { reportId: 1 },
      limit: BATCH,
    });
    if (batch.length === 0) break;
    for (const report of batch) {
      await update<ListedReport>(
        db,
        COLLECTIONS.summaries,
        { reportId: report.reportId },
        { reportId: report.reportId, url: report.url, summary: report.summary },
        { upsert: true },
      );
      written += 1;
    }
    after = batch[batch.length - 1]!.reportId;
  }
  console.log(`${db}.${COLLECTIONS.summaries}: ${written} report summar${written === 1 ? 'y' : 'ies'} written (upserts, nothing deleted)`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
