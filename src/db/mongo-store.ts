/**
 * The web UI's reports in MongoDB: one shared history for the team.
 *
 * Each payload (report, run, categories) is stored as the same JSON text the
 * file store writes, so a report reads back exactly as the CLI's would: a
 * missing field stays missing (BSON would turn `undefined` into null) and a
 * non-finite number becomes null exactly as JSON makes it. The fields the code
 * filters and sorts on sit beside the text as plain values.
 *
 * Writes are inserts, `$set` upserts and add-only (`$setOnInsert`) upserts. Nothing here deletes.
 */
import type { AggregatedReport, NormalizedReport } from '../types.js';
import type { ReportCategories } from '../categories.js';
import {
  hostKey,
  idPrefix,
  namesReportId,
  SearchTooSlowError,
  summarize,
  SummaryNotSavedError,
  type ListOptions,
  type ReportStore,
  type ReportSummary,
} from '../report-store.js';
import type { Filter } from 'mongodb';
import { atomicUpsert, estimatedCount, find, findOne, getDBName, indexesOf, update } from './mongo.js';

export const COLLECTIONS = { reports: 'reports', runs: 'runs', categories: 'categories', summaries: 'summaries' } as const;

/** A search may run this long; past it, the sidebar is told to narrow it (#3). */
export const SEARCH_MAX_MS = 2000;

/** One index a query relies on. `unique` defaults to true. */
export interface IndexSpec {
  collection: string;
  keys: Record<string, 1 | -1>;
  unique?: boolean;
}

/**
 * The unique indexes the UI's queries rely on. `npm run db:indexes` creates
 * them; the server only checks they are there (it never creates an index).
 */
export const REQUIRED_INDEXES: IndexSpec[] = [
  { collection: COLLECTIONS.reports, keys: { reportId: 1 } },
  { collection: COLLECTIONS.runs, keys: { reportId: 1, index: 1 } },
  { collection: COLLECTIONS.categories, keys: { reportId: 1 } },
  { collection: COLLECTIONS.summaries, keys: { reportId: 1 } },
];

/**
 * Indexes `npm run db:indexes` also creates, which the server does not require: without them the
 * queries still work, only slower. The plain report list leaves the daily scan's reports out
 * (`summary.source` not 'scan'); walking the reportId index, it reads past every scan report to fill
 * a page, about 50 more a day. With this index MongoDB can read only the reports that are not the scan's
 * instead, all of them, keeping the newest page in memory: "not 'scan'" is two ranges of the first key, so
 * the index cannot give reportId order. It picks whichever plan reads less (code review #5; item 5 code review #4).
 */
export const OPTIONAL_INDEXES: IndexSpec[] = [
  { collection: COLLECTIONS.summaries, keys: { 'summary.source': 1, reportId: -1 }, unique: false },
];

/** Which required indexes a database lacks, given each collection's index list. */
export function missingIndexes(
  existing: Record<string, Array<{ key: Record<string, unknown>; unique?: boolean }>>,
  required: IndexSpec[] = REQUIRED_INDEXES,
): string[] {
  const same = (a: Record<string, unknown>, b: Record<string, unknown>) => JSON.stringify(a) === JSON.stringify(b);
  return required
    .filter((spec) => {
      const unique = spec.unique ?? true;
      return !(existing[spec.collection] ?? []).some((index) => (!unique || index.unique === true) && same(index.key, spec.keys));
    })
    .map((spec) => `${spec.collection} ${JSON.stringify(spec.keys)}${spec.unique ?? true ? ' (unique)' : ''}`);
}

/** Read the index lists of the live database and report any required one that is missing. */
export async function checkIndexes(required: IndexSpec[] = REQUIRED_INDEXES): Promise<string[]> {
  const existing: Record<string, Array<{ key: Record<string, unknown>; unique?: boolean }>> = {};
  for (const { collection } of required) existing[collection] ??= await indexesOf(getDBName(), collection);
  return missingIndexes(existing, required);
}

/** Escapes text so a search for "a.b" matches a dot, not any character. */
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface ReportDoc {
  reportId: string;
  host: string;
  url: string;
  strategy: string;
  generatedAt: string;
  summary: ReportSummary;
  /** The report as JSON text. */
  report: string;
  savedAt: string;
  updatedAt?: string;
}

/**
 * One report as the list shows it, kept apart from the large report text so a
 * list page or a search reads only small documents.
 */
export interface SummaryDoc {
  reportId: string;
  url: string;
  summary: ReportSummary;
}

interface RunDoc {
  reportId: string;
  index: number;
  /** One run as JSON text. */
  run: string;
}

interface CategoriesDoc {
  reportId: string;
  /** The median run's other categories as JSON text. */
  categories: string;
  savedAt: string;
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;
/** Report ids per tagging update (see tagScanReports). */
const TAG_BATCH = 500;

function isSafeId(reportId: string): boolean {
  return typeof reportId === 'string' && SAFE_ID.test(reportId);
}

/** For writes: a report id from our own code that is not safe is a bug. */
function assertReportId(reportId: string): void {
  if (!isSafeId(reportId)) throw new Error(`invalid reportId: ${reportId}`);
}

function reportFields(report: AggregatedReport) {
  const host = hostKey(report.url);
  return {
    host,
    url: report.url,
    strategy: report.strategy,
    generatedAt: report.generatedAt,
    summary: summarize(report, host),
    report: JSON.stringify(report),
  };
}

/**
 * The summaries filter for one list page. A search shaped like a report id matches the
 * start of the id, case-sensitive, so the reportId index answers it (#18). Any other
 * search matches the page address or the id anywhere, ignoring case (#13).
 */
export function listFilter(options: ListOptions): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  const id: Record<string, unknown> = {};
  if (options.before !== undefined) id.$lt = options.before;
  const prefix = options.q ? idPrefix(options.q) : null;
  if (prefix !== null) id.$regex = `^${escapeRegex(prefix)}`;
  if (Object.keys(id).length > 0) filter.reportId = id;
  if (options.q && prefix === null) {
    const pattern = { $regex: escapeRegex(options.q), $options: 'i' };
    filter.$or = [{ url: pattern }, { reportId: pattern }];
  }
  // The daily scan's reports only when asked for. Read from the small summary while walking the
  // reportId index; `$ne` also keeps summaries written before the tag existed (no field). A search that
  // names a report id finds its report either way (an id pasted from an issue); a bare date does not.
  if (!options.scans && !namesReportId(options.q)) filter['summary.source'] = { $ne: 'scan' };
  return filter;
}

/** How often the server adds list entries missing from summaries (#17). */
export const SUMMARY_SYNC_MS = 10 * 60 * 1000;

/**
 * Adds a summary for each report that has none: one saved by a server from before
 * summaries existed, or whose list entry failed to write (#16, #17, #19). It only adds
 * (`$setOnInsert`): an entry that exists is never changed, so it cannot put back an old
 * score. Unless `all`, it first compares the two collection counts (metadata, no scan)
 * and stops when nothing is missing. Returns how many it added.
 */
export async function fillMissingSummaries(options: { all?: boolean; batch?: number } = {}): Promise<number> {
  const db = getDBName();
  const batch = options.batch ?? 500;
  if (!options.all) {
    const [summaries, reports] = await Promise.all([
      estimatedCount(db, COLLECTIONS.summaries),
      estimatedCount(db, COLLECTIONS.reports),
    ]);
    if (summaries >= reports) return 0;
  }
  let after = '';
  let added = 0;
  for (;;) {
    const page = await find<ReportDoc>(db, COLLECTIONS.reports, after ? { reportId: { $gt: after } } : {}, {
      // No _id: the reportId index alone answers the page, so no report text is read.
      projection: { _id: 0, reportId: 1 },
      sort: { reportId: 1 },
      limit: batch,
    });
    if (page.length === 0) break;
    after = page[page.length - 1]!.reportId;
    const ids = page.map((doc) => doc.reportId);
    const listed = await find<SummaryDoc>(db, COLLECTIONS.summaries, { reportId: { $in: ids } }, { projection: { _id: 0, reportId: 1 } });
    const have = new Set(listed.map((doc) => doc.reportId));
    const missing = ids.filter((reportId) => !have.has(reportId));
    if (missing.length === 0) continue;
    const reports = await find<ReportDoc>(db, COLLECTIONS.reports, { reportId: { $in: missing } }, {
      projection: { reportId: 1, url: 1, summary: 1 },
    });
    for (const doc of reports) {
      if (!doc.summary) continue;
      try {
        const result = await atomicUpsert<SummaryDoc>(db, COLLECTIONS.summaries, { reportId: doc.reportId }, { url: doc.url, summary: doc.summary });
        added += result.upsertedCount;
      } catch (error) {
        // Another writer added it first: the entry is there, which is all this wants.
        if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      }
    }
  }
  return added;
}

/** MongoDB's answer when maxTimeMS ran out (error 50, MaxTimeMSExpired). */
function isTimeLimit(error: unknown): boolean {
  const { code, codeName } = (error ?? {}) as { code?: unknown; codeName?: unknown };
  return code === 50 || codeName === 'MaxTimeMSExpired';
}

/** A report's list entry, upserted (never deleted) beside the report itself. */
export async function saveSummary(db: string, report: AggregatedReport): Promise<void> {
  const host = hostKey(report.url);
  const write = () =>
    update<SummaryDoc>(
      db,
      COLLECTIONS.summaries,
      { reportId: report.reportId },
      { reportId: report.reportId, url: report.url, summary: summarize(report, host) },
      { upsert: true },
    );
  try {
    await write();
  } catch (error) {
    // Two upserts inserted the same new entry at once (the fill and this write): MongoDB 3.6
    // does not retry that, so this does. The entry exists now, so the retry updates it.
    if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
    await write();
  }
}

export class MongoStore implements ReportStore {
  async saveReport(report: AggregatedReport, runs: NormalizedReport[]) {
    assertReportId(report.reportId);
    const db = getDBName();
    // Runs first: the report document is what lists a report, so it only appears once its runs are stored.
    for (const [index, run] of runs.entries()) {
      await update<RunDoc>(
        db,
        COLLECTIONS.runs,
        { reportId: report.reportId, index },
        { reportId: report.reportId, index, run: JSON.stringify(run) },
        { upsert: true },
      );
    }
    await update<ReportDoc>(
      db,
      COLLECTIONS.reports,
      { reportId: report.reportId },
      { reportId: report.reportId, ...reportFields(report), savedAt: new Date().toISOString() },
      { upsert: true },
    );
    const location = `mongodb ${db}.${COLLECTIONS.reports}`;
    // Last: the list reads summaries, so a report shows up only once everything it needs is stored.
    // The report is stored by now, so a failure here says so rather than "not saved" (#19).
    try {
      await saveSummary(db, report);
    } catch (error) {
      throw new SummaryNotSavedError(location, error);
    }
    return { reportId: report.reportId, location };
  }

  async updateReport(input: AggregatedReport): Promise<void> {
    assertReportId(input.reportId);
    // A scan report tagged after it was saved ("Tag old scan reports") carries the tag only in its list
    // entry and its stored list fields, not in its JSON. Keep it: a rewrite must not put that report back into the
    // report list. Both are read: a report whose list entry is missing (to be rebuilt by the fill) is tagged in its
    // stored list fields only (item 5 self-review #2).
    let report = input;
    if (!report.source) {
      const [entry, stored] = await Promise.all([
        findOne<SummaryDoc>(getDBName(), COLLECTIONS.summaries, { reportId: report.reportId }, { projection: { 'summary.source': 1 } }),
        findOne<ReportDoc>(getDBName(), COLLECTIONS.reports, { reportId: report.reportId }, { projection: { 'summary.source': 1 } }),
      ]);
      if (entry?.summary?.source === 'scan' || stored?.summary?.source === 'scan') report = { ...report, source: 'scan' };
    }
    const result = await update<ReportDoc>(
      getDBName(),
      COLLECTIONS.reports,
      { reportId: report.reportId },
      { ...reportFields(report), updatedAt: new Date().toISOString() },
    );
    if (result.matchedCount === 0) throw new Error(`no stored report "${report.reportId}"`);
    await saveSummary(getDBName(), report);
  }

  async saveCategories(report: Pick<AggregatedReport, 'reportId' | 'url'>, categories: ReportCategories) {
    assertReportId(report.reportId);
    await update<CategoriesDoc>(
      getDBName(),
      COLLECTIONS.categories,
      { reportId: report.reportId },
      { reportId: report.reportId, categories: JSON.stringify(categories), savedAt: new Date().toISOString() },
      { upsert: true },
    );
  }

  // Reads take ids from URLs: one that cannot exist is simply not stored (a 404, as the file store answers).
  async loadReport(reportId: string): Promise<AggregatedReport | null> {
    if (!isSafeId(reportId)) return null;
    const doc = await findOne<ReportDoc>(getDBName(), COLLECTIONS.reports, { reportId }, { projection: { report: 1 } });
    return doc ? (JSON.parse(doc.report) as AggregatedReport) : null;
  }

  async loadRuns(reportId: string): Promise<NormalizedReport[] | null> {
    if (!isSafeId(reportId)) return null;
    const docs = await find<RunDoc>(getDBName(), COLLECTIONS.runs, { reportId }, { sort: { index: 1 } });
    return docs.length > 0 ? docs.map((doc) => JSON.parse(doc.run) as NormalizedReport) : null;
  }

  async loadCategories(reportId: string): Promise<ReportCategories | null> {
    if (!isSafeId(reportId)) return null;
    const doc = await findOne<CategoriesDoc>(getDBName(), COLLECTIONS.categories, { reportId });
    return doc ? (JSON.parse(doc.categories) as ReportCategories) : null;
  }

  async tagScanReports(reportIds: string[]): Promise<number> {
    let tagged = 0;
    // In batches, so one update never carries an unbounded list. Each matches only untagged entries,
    // so a second run (or a report the scan just saved, tagged at save) changes nothing.
    for (let start = 0; start < reportIds.length; start += TAG_BATCH) {
      const batch = reportIds.slice(start, start + TAG_BATCH);
      // The report's own list fields first (code review #1): a report with no list entry gets one rebuilt from
      // them (fillMissingSummaries), and it must come back tagged, not into the list. Only a report that has
      // list fields: tagging one without would give it an entry with nothing but the tag.
      await update<ReportDoc>(
        getDBName(),
        COLLECTIONS.reports,
        { reportId: { $in: batch }, summary: { $exists: true }, 'summary.source': { $ne: 'scan' } } as Filter<ReportDoc>,
        { 'summary.source': 'scan' } as Partial<ReportDoc>,
        { multi: true },
      );
      // Counted from the list entries: what leaves the list now.
      const result = await update<SummaryDoc>(
        getDBName(),
        COLLECTIONS.summaries,
        { reportId: { $in: batch }, 'summary.source': { $ne: 'scan' } } as Filter<SummaryDoc>,
        { 'summary.source': 'scan' } as Partial<SummaryDoc>,
        { multi: true },
      );
      tagged += result.modifiedCount;
    }
    return tagged;
  }

  async listSummaries(options: ListOptions = {}): Promise<ReportSummary[]> {
    // Report ids are timestamp-prefixed, so a reverse sort is newest first, as the file store lists them.
    // The sort walks the unique reportId index, so a page reads only that page, plus, without scans=1, the daily
    // scan's reports it passes over (see OPTIONAL_INDEXES).
    // It reads the small summaries collection, never the report text: a search that has to scan
    // reads only small documents, and is stopped after SEARCH_MAX_MS.
    const filter = listFilter(options);
    try {
      const docs = await find<SummaryDoc>(getDBName(), COLLECTIONS.summaries, filter, {
        projection: { summary: 1 },
        sort: { reportId: -1 },
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.q ? { maxTimeMS: SEARCH_MAX_MS } : {}),
      });
      return docs.map((doc) => doc.summary);
    } catch (error) {
      if (isTimeLimit(error)) throw new SearchTooSlowError(SEARCH_MAX_MS / 1000);
      throw error;
    }
  }
}
