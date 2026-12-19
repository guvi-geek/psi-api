/**
 * The web UI's reports in MongoDB, against the real dev server (through the VPN
 * or the cloudflared tunnel). Skipped when MONGODB_URI is not set.
 *
 * It writes to the PSI-API-test database, never PSI-API. GUVI bans deletes, so
 * nothing is cleaned up: every test uses report ids no other run can repeat,
 * and the test database grows by a few small documents each run.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { aggregateReports } from '../src/aggregate.js';
import { applyTargets } from '../src/targets.js';
import { closeMongo, connectMongo, count, find, findOne, getDBName, indexesOf, isNamespaceNotFound, update } from '../src/db/mongo.js';
import { COLLECTIONS, fillMissingSummaries, listFilter, MongoStore } from '../src/db/mongo-store.js';
import { buildServer } from '../src/server.js';
import { makeReport } from './helpers.js';
import type { AggregatedReport, NormalizedReport } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ALL = JSON.parse(readFileSync(path.join(here, 'fixtures', 'raw-all-categories-real.json'), 'utf8'));
const hasMongo = Boolean(process.env.MONGODB_URI);

/** A report id no earlier run used: this run's start plus a counter, in seconds. */
const started = Date.now();
let nextId = 0;
function freshId(strategy: 'mobile' | 'desktop' = 'mobile'): string {
  const date = new Date(started + (nextId += 1) * 1000 + Math.floor(Math.random() * 1000) * 60_000);
  return `${date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-')}-${strategy}`;
}

function storedReport(reportId: string): { report: AggregatedReport; runs: NormalizedReport[] } {
  const runs = [50, 60, 55].map((score, i) => makeReport({ score, fetchTime: `${reportId}-${i}` }));
  return { report: applyTargets(aggregateReports(runs, { reportId, runsRequested: 3 })), runs };
}

describe.skipIf(!hasMongo)('MongoStore on the dev MongoDB', () => {
  const store = new MongoStore();
  let previousDb: string | undefined;

  beforeAll(async () => {
    previousDb = process.env.PSI_MONGO_DB;
    process.env.PSI_MONGO_DB = 'PSI-API-test';
    await connectMongo();
  });

  afterAll(async () => {
    await closeMongo();
    if (previousDb === undefined) delete process.env.PSI_MONGO_DB;
    else process.env.PSI_MONGO_DB = previousDb;
  });

  it('writes to the test database only', () => {
    expect(getDBName()).toBe('PSI-API-test');
  });

  it('reads a collection not created yet as having no indexes, and only that error (#15)', async () => {
    expect(await indexesOf(getDBName(), `never-created-${Date.now()}`)).toEqual([]);
    expect(isNamespaceNotFound({ code: 26, codeName: 'NamespaceNotFound' })).toBe(true);
    expect(isNamespaceNotFound({ code: 13, codeName: 'Unauthorized' })).toBe(false);
    expect(isNamespaceNotFound(new Error('connection closed'))).toBe(false);
  });

  it('adds the list entry of a report that has none, and never changes one that exists (#16, #17, #19)', async () => {
    const db = getDBName();
    const listedId = freshId();
    const { report, runs } = storedReport(listedId);
    await store.saveReport(report, runs);
    // An older server's save: the same report under another id, in reports only.
    const unlistedId = freshId('desktop');
    const doc = (await findOne<Record<string, unknown>>(db, COLLECTIONS.reports, { reportId: listedId }))!;
    const { _id, ...fields } = doc;
    const summary = { ...(fields.summary as object), reportId: unlistedId };
    const text = JSON.stringify({ ...JSON.parse(fields.report as string), reportId: unlistedId });
    await update(db, COLLECTIONS.reports, { reportId: unlistedId }, { ...fields, reportId: unlistedId, report: text, summary }, { upsert: true });
    expect(await store.listSummaries({ q: unlistedId })).toEqual([]);
    // A list entry that differs from its report, as one written after the batch was read.
    await update(db, COLLECTIONS.summaries, { reportId: listedId }, { 'summary.score': 1 });

    await fillMissingSummaries({ all: true });
    expect((await store.listSummaries({ q: unlistedId })).map((entry) => entry.reportId)).toEqual([unlistedId]);
    expect((await store.listSummaries({ q: listedId }))[0]!.score).toBe(1);
    // Nothing is missing now, so a second pass adds nothing for these two.
    await fillMissingSummaries({ all: true });
    expect(await count(db, COLLECTIONS.summaries, { reportId: { $in: [listedId, unlistedId] } })).toBe(2);
  });

  it('answers a search shaped like a report id from the reportId index, with no scan (#18)', async () => {
    const reportId = freshId();
    const { report, runs } = storedReport(reportId);
    await store.saveReport(report, runs);
    expect((await store.listSummaries({ q: reportId.toLowerCase(), limit: 5 })).map((entry) => entry.reportId)).toEqual([reportId]);
    const client = await connectMongo();
    const plan = await client
      .db(getDBName())
      .collection(COLLECTIONS.summaries)
      .find(listFilter({ q: reportId.toLowerCase() }))
      .sort({ reportId: -1 })
      .limit(5)
      .explain('executionStats');
    expect(JSON.stringify(plan.queryPlanner?.winningPlan ?? plan)).not.toContain('COLLSCAN');
    // The index bounds hold only ids that start with it: a handful of keys, not the whole index.
    expect(plan.executionStats.totalKeysExamined).toBeLessThanOrEqual(5);
    expect(plan.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
  });

  it('reads back exactly the report, runs and categories it saved', async () => {
    const reportId = freshId();
    const { report, runs } = storedReport(reportId);
    const saved = await store.saveReport(report, runs);
    expect(saved).toEqual({ reportId, location: 'mongodb PSI-API-test.reports' });

    // Exactly what the file store would give back: the JSON of what was saved.
    expect(await store.loadReport(reportId)).toEqual(JSON.parse(JSON.stringify(report)));
    expect(await store.loadRuns(reportId)).toEqual(JSON.parse(JSON.stringify(runs)));
    expect(await count(getDBName(), COLLECTIONS.runs, { reportId })).toBe(3);

    expect(await store.loadCategories(reportId)).toBeNull();
    await store.saveCategories(report, { seo: { title: 'SEO', score: 92 } as never });
    expect(await store.loadCategories(reportId)).toEqual({ seo: { title: 'SEO', score: 92 } });
  });

  it('lists every report newest first, with the sidebar fields', async () => {
    const older = freshId();
    const newer = freshId('desktop');
    for (const id of [older, newer]) {
      const { report, runs } = storedReport(id);
      await store.saveReport(report, runs);
    }
    const summaries = await store.listSummaries();
    const ids = summaries.map((summary) => summary.reportId);
    expect(ids.indexOf(newer)).toBeGreaterThanOrEqual(0);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(summaries.find((summary) => summary.reportId === older)).toMatchObject({
      reportId: older,
      host: 'example.com',
      strategy: 'mobile',
      score: 55,
      runsRequested: 3,
      runsSucceeded: 3,
    });
  });

  it('rewrites a report on update and leaves its runs alone', async () => {
    const reportId = freshId();
    const { report, runs } = storedReport(reportId);
    await store.saveReport(report, runs);
    await store.updateReport({ ...report, stat: 'mean' });
    expect((await store.loadReport(reportId))?.stat).toBe('mean');
    // The list reads summaries, so the update rewrites its entry there too.
    expect((await store.listSummaries({ q: reportId })).map((summary) => summary.stat)).toEqual(['mean']);
    expect(await store.loadRuns(reportId)).toHaveLength(3);
    await expect(store.updateReport({ ...report, reportId: freshId() })).rejects.toThrow(/no stored report/);
  });

  it('pages with before and limit, and searches as text: any case, regex characters taken literally (#14)', async () => {
    // A page address no other run uses, with capitals and regex characters in it.
    const tag = Math.random().toString(16).slice(2, 10);
    const url = `https://Paging-${tag}.test/A+b(1)`;
    const older = freshId();
    const second = freshId();
    // An old-format id and a new-format id from the same second: the new one sorts after it.
    const ids = [older, second, `${second}-0a1b2c`];
    // freshId adds random minutes, so newest first is plain id order, descending.
    const newestFirst = [...ids].sort().reverse();
    expect(newestFirst.indexOf(ids[2]!)).toBe(newestFirst.indexOf(second) - 1);
    for (const reportId of ids) {
      const { report, runs } = storedReport(reportId);
      await store.saveReport({ ...report, url }, runs);
    }
    const q = url.toLowerCase().replace('paging', 'PAGING');
    const chain: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await store.listSummaries({ q, limit: 1, ...(before ? { before } : {}) });
      if (page.length === 0) break;
      expect(page).toHaveLength(1);
      chain.push(page[0]!.reportId);
      before = page[0]!.reportId;
    }
    expect(chain).toEqual(newestFirst);
    // "." and "(" are not regex: "A.b" does not match "A+b", and "(1)" matches only itself.
    expect(await store.listSummaries({ q: `${tag}.test/A.b` })).toEqual([]);
    expect((await store.listSummaries({ q: `${tag}.TEST/a+B(1)` })).map((s) => s.reportId)).toEqual(newestFirst);
    // The search also finds a report by its id (#13).
    expect((await store.listSummaries({ q: `${second}-0A1B2C`, limit: 5 })).map((s) => s.reportId)).toEqual([ids[2]]);
  });

  it('returns null for a report it does not hold or an id that cannot exist, and refuses to write one', async () => {
    expect(await store.loadReport(freshId())).toBeNull();
    expect(await store.loadRuns(freshId())).toBeNull();
    expect(await store.loadReport('{"$ne": null}')).toBeNull();
    expect(await store.loadCategories('abc def')).toBeNull();
    const { report, runs } = storedReport(freshId());
    await expect(store.saveReport({ ...report, reportId: '../x' }, runs)).rejects.toThrow(/invalid reportId/);
  });

  it('keeps daily scan reports out of the list, tags old ones once, and keeps the tag through a rewrite (item 5)', async () => {
    // Whether the list (no search) would show this report: the list's own filter, narrowed to its id. A search
    // by the id itself would not do: a search shaped like an id finds scan reports on purpose (review #9).
    const listed = async (reportId: string, scans: boolean) =>
      (await find<{ reportId: string }>(getDBName(), COLLECTIONS.summaries, { ...listFilter({ scans }), reportId })).map((doc) => doc.reportId);
    // Tagged at save: left out by default, listed with scans, and tagged in the list entry.
    const tagged = freshId();
    const saved = storedReport(tagged);
    await store.saveReport({ ...saved.report, source: 'scan' }, saved.runs);
    expect(await listed(tagged, false)).toEqual([]);
    expect(await listed(tagged, true)).toEqual([tagged]);
    expect((await store.listSummaries({ q: tagged, scans: true }))[0]).toMatchObject({ source: 'scan' });
    // Its id pasted into the search finds it without `scans` (review #9).
    expect((await store.listSummaries({ q: tagged })).map((summary) => summary.reportId)).toEqual([tagged]);
    // Saved before tagging existed: listed until "Tag old scan reports" tags it, once.
    const old = freshId();
    const oldReport = storedReport(old);
    await store.saveReport(oldReport.report, oldReport.runs);
    expect(await listed(old, false)).toEqual([old]);
    expect(await store.tagScanReports([old, tagged])).toBe(1);
    expect(await listed(old, false)).toEqual([]);
    expect(await store.tagScanReports([old, tagged])).toBe(0);
    // A rewrite (reanalyze) from a report that does not carry the tag keeps it, so the report stays out.
    await store.updateReport(oldReport.report);
    expect(await listed(old, false)).toEqual([]);
    expect(await store.loadReport(old)).toMatchObject({ source: 'scan' });
    // A report measured by hand is untouched by all of it.
    const manual = freshId();
    const manualReport = storedReport(manual);
    await store.saveReport(manualReport.report, manualReport.runs);
    expect(await listed(manual, false)).toEqual([manual]);
  });

  it('tags an old scan report that has no list entry, so the entry rebuilt later stays out of the list (code review #1)', async () => {
    const db = getDBName();
    const listed = async (reportId: string) =>
      (await find<{ reportId: string }>(db, COLLECTIONS.summaries, { ...listFilter({}), reportId })).map((doc) => doc.reportId);
    // A scan report saved before tagging existed whose list entry failed to write: in reports only.
    const source = freshId();
    const saved = storedReport(source);
    await store.saveReport(saved.report, saved.runs);
    const { _id, ...fields } = (await findOne<Record<string, unknown>>(db, COLLECTIONS.reports, { reportId: source }))!;
    const unlisted = freshId('desktop');
    const text = JSON.stringify({ ...JSON.parse(fields.report as string), reportId: unlisted });
    await update(db, COLLECTIONS.reports, { reportId: unlisted }, { ...fields, reportId: unlisted, report: text, summary: { ...(fields.summary as object), reportId: unlisted } }, { upsert: true });
    // No list entry to tag: none counted, but the report itself is tagged.
    expect(await store.tagScanReports([unlisted])).toBe(0);
    expect(await findOne<Record<string, unknown>>(db, COLLECTIONS.reports, { reportId: unlisted })).toMatchObject({ summary: { source: 'scan' } });
    // The server adds the missing entry from the report: tagged, so not in the list.
    await fillMissingSummaries({ all: true });
    expect(await count(db, COLLECTIONS.summaries, { reportId: unlisted })).toBe(1);
    expect(await listed(unlisted)).toEqual([]);
  });

  it('keeps the tag when a tagged report with no list entry is rewritten before the entry is rebuilt (item 5 self-review #2)', async () => {
    const db = getDBName();
    const listed = async (reportId: string) =>
      (await find<{ reportId: string }>(db, COLLECTIONS.summaries, { ...listFilter({}), reportId })).map((doc) => doc.reportId);
    const source = freshId();
    const saved = storedReport(source);
    await store.saveReport(saved.report, saved.runs);
    const { _id, ...fields } = (await findOne<Record<string, unknown>>(db, COLLECTIONS.reports, { reportId: source }))!;
    const unlisted = freshId('desktop');
    const text = JSON.stringify({ ...JSON.parse(fields.report as string), reportId: unlisted });
    await update(db, COLLECTIONS.reports, { reportId: unlisted }, { ...fields, reportId: unlisted, report: text, summary: { ...(fields.summary as object), reportId: unlisted } }, { upsert: true });
    await store.tagScanReports([unlisted]);
    // A reanalyze rewrites it from its JSON, which carries no tag, before the fill adds its list entry.
    await store.updateReport(JSON.parse(text));
    expect(await findOne<Record<string, unknown>>(db, COLLECTIONS.reports, { reportId: unlisted })).toMatchObject({ summary: { source: 'scan' } });
    expect(await count(db, COLLECTIONS.summaries, { reportId: unlisted })).toBe(1);
    expect(await listed(unlisted)).toEqual([]);
  });

  describe('the UI server on MongoDB', () => {
    let app: FastifyInstance;
    let calls = 0;
    const fetchImpl = (async () => {
      const raw = JSON.parse(JSON.stringify(ALL));
      raw.lighthouseResult.fetchTime = new Date(started + (calls += 1) * 1000).toISOString();
      return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    beforeAll(async () => {
      process.env.PSI_API_KEY ??= 'test-key';
      app = buildServer({ store, fetchImpl, sleepImpl: async () => {} });
      await app.ready();
    });

    afterAll(async () => {
      await app.close();
    });

    it('measures, lists, reads, shows categories and reanalyzes, all from MongoDB', async () => {
      const measured = await app.inject({
        method: 'POST',
        url: '/report',
        payload: { url: `https://www.guvi.in/zen-class/?t=${started}`, runs: 2, force: true },
      });
      expect(measured.statusCode).toBe(200);
      const reportId = measured.json().reportId as string;
      expect(await count(getDBName(), COLLECTIONS.reports, { reportId })).toBe(1);
      expect(await count(getDBName(), COLLECTIONS.runs, { reportId })).toBe(2);
      expect(await count(getDBName(), COLLECTIONS.categories, { reportId })).toBe(1);

      // Its own address, since the shared test database holds other runs' reports, some with later ids.
      const list = (await app.inject({ method: 'GET', url: `/reports?q=${encodeURIComponent(`?t=${started}`)}` })).json();
      expect(list.reports.find((row: { reportId: string }) => row.reportId === reportId)).toMatchObject({ host: 'www.guvi.in' });

      expect((await app.inject({ method: 'GET', url: `/report/${reportId}` })).json().reportId).toBe(reportId);
      const categories = (await app.inject({ method: 'GET', url: `/report/${reportId}/categories` })).json();
      expect(categories.categories.accessibility).toMatchObject({ title: 'Accessibility', score: 97 });
      expect((await app.inject({ method: 'GET', url: `/report/${reportId}/diagnosis` })).statusCode).toBe(200);

      const reanalyzed = await app.inject({ method: 'POST', url: '/reanalyze', payload: { reportId, save: true } });
      expect(reanalyzed.statusCode).toBe(200);
      expect(reanalyzed.json().reanalyzed[0]).toMatchObject({ reportId, saved: true });
      expect(await count(getDBName(), COLLECTIONS.runs, { reportId })).toBe(2);
    });
  });
});
