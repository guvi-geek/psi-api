/**
 * Adds the report list entry (`summaries`) of every stored report that has none:
 * `npm run db:backfill-summaries`. The server does the same at start and every
 * 10 minutes, so this is only needed to do it by hand.
 *
 * It only adds (`$setOnInsert`): an entry that exists is never changed, so it is
 * safe to run while servers are running, and safe to run again. It reads each
 * report's id, address and list fields, never the report text, and never deletes.
 */
import 'dotenv/config';
import { closeMongo, connectMongo, getDBName } from '../src/db/mongo.js';
import { COLLECTIONS, fillMissingSummaries } from '../src/db/mongo-store.js';

async function main(): Promise<void> {
  await connectMongo();
  const added = await fillMissingSummaries({ all: true, batch: 200 });
  console.log(`${getDBName()}.${COLLECTIONS.summaries}: ${added} missing report summar${added === 1 ? 'y' : 'ies'} added (adds only, never overwrites or deletes)`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
