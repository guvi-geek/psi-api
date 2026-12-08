/**
 * Seeds the daily scan's page list (#20): `npm run db:seed-scan-pages`. The 19
 * key marketing pages on www.guvi.in, from psi-daily-scan-pages.md (7 Dec).
 *
 * It upserts by `url` and only adds (`$setOnInsert`): a page already in the list
 * keeps its group and on/off state, so it is safe to run again. It never deletes.
 */
import 'dotenv/config';
import { atomicUpsert, closeMongo, connectMongo, getDBName } from '../src/db/mongo.js';
import { validateTargetUrl } from '../src/psiClient.js';
import { SCAN_COLLECTIONS, type PageGroup, type ScanPage } from '../src/scan/scan-store.js';

const SITE = 'https://www.guvi.in';

/** Group A: stable pages. */
const GROUP_A = [
  '/',
  '/zen-class',
  '/zen-class/ai-ml-programme',
  '/zen-class/data-science-course',
  '/zen-class/devops-course',
  '/zen-class/business-analyst-course',
  '/zen-class/full-stack-development-course',
  '/zen-class/fde-programme',
  '/courses',
  '/courses-video',
  '/career-consultation-with-hcl-guvi',
  '/mlp/consultation-page',
  '/mlp/consultation-page-new',
];

/** Group B: campaign pages. SEO replaces them each month in the UI. */
const GROUP_B = [
  '/mlp/devops-oct-sw-onenine',
  '/mlp/aiml-north-twoone',
  '/webinar/master-data-science-machine-learning',
  '/mlp/devops-sw-dec-five',
  '/mlp/data-science-new',
  '/mlp/arun-sir-masterclass-influencer',
];

async function main(): Promise<void> {
  await connectMongo();
  const db = getDBName();
  const now = new Date();
  const pages: Array<[string, PageGroup]> = [...GROUP_A.map((path): [string, PageGroup] => [path, 'A']), ...GROUP_B.map((path): [string, PageGroup] => [path, 'B'])];
  let added = 0;
  for (const [path, group] of pages) {
    // The same form the UI's "add a page" stores, so the two never list one page twice.
    const { url } = validateTargetUrl(`${SITE}${path}`);
    const result = await atomicUpsert<ScanPage>(db, SCAN_COLLECTIONS.pages, { url }, { group, active: true, addedAt: now, updatedAt: now, updatedBy: 'seed' });
    added += result.upsertedCount;
  }
  console.log(`${db}.${SCAN_COLLECTIONS.pages}: ${added} of ${pages.length} pages added (${pages.length - added} already listed; nothing changed or deleted)`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
