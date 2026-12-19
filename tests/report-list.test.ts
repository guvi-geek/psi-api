/**
 * The report list a page at a time (#3): GET /reports and the store's list
 * options, and the server's check that MongoDB has the indexes the list needs.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { aggregateReports } from '../src/aggregate.js';
import { applyTargets } from '../src/targets.js';
import { saveReport } from '../src/storage.js';
import { buildServer } from '../src/server.js';
import { FileStore, idPrefix, matchesList, namesReportId, SearchTooSlowError } from '../src/report-store.js';
import { listFilter, missingIndexes, REQUIRED_INDEXES } from '../src/db/mongo-store.js';
import { reportsPath } from '../web/src/run.js';
import { main } from '../src/cli.js';
import { makeReport } from './helpers.js';

// Seven reports, one a minute, on two pages of one site and one of another.
const IDS = Array.from({ length: 7 }, (_, i) => `2026-11-27T10-0${i}-00Z-mobile-00000${i}`);
const urlOf = (i: number) => (i === 3 ? 'https://other.test/' : i % 2 ? 'https://site.test/a' : 'https://site.test/b');
let dir: string;
let app: FastifyInstance;
let previous: string | undefined;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'psi-api-report-list-'));
  previous = process.env.PSI_DATA_DIR;
  process.env.PSI_DATA_DIR = dir;
  for (const [i, reportId] of IDS.entries()) {
    const runs = [makeReport({ fetchTime: `f${i}`, url: urlOf(i) })];
    const report = applyTargets(aggregateReports(runs, { reportId, runsRequested: 1 }));
    await saveReport({ ...report, url: urlOf(i) }, runs, dir);
  }
  app = buildServer({ store: new FileStore() });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
  if (previous === undefined) delete process.env.PSI_DATA_DIR;
  else process.env.PSI_DATA_DIR = previous;
});

const newestFirst = [...IDS].reverse();
const ids = (body: { reports: Array<{ reportId: string }> }) => body.reports.map((report) => report.reportId);

describe('GET /reports, a page at a time', () => {
  it('returns one page and a cursor for the next', async () => {
    const first = (await app.inject({ method: 'GET', url: '/reports?limit=3' })).json();
    expect(ids(first)).toEqual(newestFirst.slice(0, 3));
    expect(first.next).toBe(newestFirst[2]);

    const second = (await app.inject({ method: 'GET', url: `/reports?limit=3&before=${first.next}` })).json();
    expect(ids(second)).toEqual(newestFirst.slice(3, 6));

    const last = (await app.inject({ method: 'GET', url: `/reports?limit=3&before=${second.next}` })).json();
    expect(ids(last)).toEqual(newestFirst.slice(6));
    expect(last.next).toBeNull();
  });

  it('has no next page when all fit', async () => {
    const body = (await app.inject({ method: 'GET', url: '/reports' })).json();
    expect(ids(body)).toEqual(newestFirst);
    expect(body.next).toBeNull();
  });

  it('pages 50 at a time by default (#14)', async () => {
    // 52 reports in a folder of their own, so the default limit is what cuts the page.
    const many = await mkdtemp(path.join(tmpdir(), 'psi-api-report-list-52-'));
    const manyIds = Array.from({ length: 52 }, (_, i) => `2026-11-27T11-${String(i).padStart(2, '0')}-00Z-mobile-${String(i).padStart(6, '0')}`);
    try {
      for (const reportId of manyIds) {
        const runs = [makeReport({ fetchTime: reportId, url: 'https://many.test/' })];
        await saveReport(applyTargets(aggregateReports(runs, { reportId, runsRequested: 1 })), runs, many);
      }
      const server = buildServer({ store: new FileStore(many) });
      await server.ready();
      const first = (await server.inject({ method: 'GET', url: '/reports' })).json();
      const second = (await server.inject({ method: 'GET', url: `/reports?before=${first.next}` })).json();
      await server.close();
      const newest = [...manyIds].reverse();
      expect(ids(first)).toEqual(newest.slice(0, 50));
      expect(first.next).toBe(newest[49]);
      expect(ids(second)).toEqual(newest.slice(50));
      expect(second.next).toBeNull();
    } finally {
      await rm(many, { recursive: true, force: true });
    }
  });

  it('filters by page address on the server, ignoring case', async () => {
    const body = (await app.inject({ method: 'GET', url: '/reports?q=OTHER.test' })).json();
    expect(ids(body)).toEqual([IDS[3]]);
    const paged = (await app.inject({ method: 'GET', url: '/reports?q=site.test/a&limit=1' })).json();
    expect(paged.reports.every((report: { url: string }) => report.url === 'https://site.test/a')).toBe(true);
    expect(paged.next).not.toBeNull();
  });

  it('also matches the report id, so a pasted id or a strategy finds its report (#13)', async () => {
    const byId = (await app.inject({ method: 'GET', url: `/reports?q=${IDS[5]!.toUpperCase()}` })).json();
    expect(ids(byId)).toEqual([IDS[5]]);
    const byMinute = (await app.inject({ method: 'GET', url: '/reports?q=T10-02' })).json();
    expect(ids(byMinute)).toEqual([IDS[2]]);
    const byStrategy = (await app.inject({ method: 'GET', url: '/reports?q=desktop' })).json();
    expect(ids(byStrategy)).toEqual([]);
    expect(matchesList({ reportId: 'x-mobile-1', url: 'https://x.test/' }, { q: 'MOBILE' })).toBe(true);
  });

  it('answers a search that ran too long with a 400 the sidebar can show', async () => {
    class SlowStore extends FileStore {
      override async listSummaries(): Promise<never> {
        throw new SearchTooSlowError(2);
      }
    }
    const slow = buildServer({ store: new SlowStore(dir) });
    await slow.ready();
    const response = await slow.inject({ method: 'GET', url: '/reports?q=a' });
    await slow.close();
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'SEARCH_TOO_SLOW' } });
  });

  it('matches a search shaped like a report id at the start of the id, in any case (#18)', async () => {
    expect(idPrefix('2026-11-27t10-05-00z-MOBILE')).toBe('2026-11-27T10-05-00Z-mobile');
    expect(idPrefix('2026-11-27')).toBe('2026-11-27');
    expect(idPrefix('zen-class')).toBeNull();
    expect(idPrefix('T10-02')).toBeNull();
    const byStart = (await app.inject({ method: 'GET', url: '/reports?q=2026-11-27t10-0' })).json();
    expect(ids(byStart)).toEqual(newestFirst);
    const one = (await app.inject({ method: 'GET', url: `/reports?q=${IDS[4]!.toLowerCase()}` })).json();
    expect(ids(one)).toEqual([IDS[4]]);
    // An id inside another id's text does not count: only the start.
    expect(matchesList({ reportId: 'x-2026-11-27T10', url: 'https://x.test/' }, { q: '2026-11-27' })).toBe(false);
    // The MongoDB filter: the start of the id, case-sensitive, so the reportId index serves it.
    // Without `scans`, the filter also leaves out the daily scan's reports (item 5), except for a search
    // shaped like a report id, which finds its report either way (review #9).
    const noScans = { 'summary.source': { $ne: 'scan' } };
    expect(listFilter({ q: '2026-11-27t10', before: 'z' })).toEqual({ reportId: { $lt: 'z', $regex: '^2026-11-27T10' } });
    expect(listFilter({ before: 'z' })).toEqual({ reportId: { $lt: 'z' }, ...noScans });
    const text = { $regex: 'a\\.b', $options: 'i' };
    expect(listFilter({ q: 'a.b' })).toEqual({ $or: [{ url: text }, { reportId: text }], ...noScans });
    expect(listFilter({ q: 'a.b', scans: true })).toEqual({ $or: [{ url: text }, { reportId: text }] });
  });

  it('refuses a limit out of range', async () => {
    expect((await app.inject({ method: 'GET', url: '/reports?limit=0' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/reports?limit=500' })).statusCode).toBe(400);
  });

  it('lists every report when asked without options, as the CLI and the sweep use it', async () => {
    expect((await new FileStore(dir).listSummaries()).map((summary) => summary.reportId)).toEqual(newestFirst);
    expect(matchesList({ reportId: 'b', url: 'https://x.test/A' }, { before: 'c', q: 'x.test/a' })).toBe(true);
    expect(matchesList({ reportId: 'c', url: 'https://x.test/' }, { before: 'c' })).toBe(false);
  });
});

describe('the sidebar asks for one page', () => {
  it('builds the request path', () => {
    expect(reportsPath()).toBe('/reports?limit=50');
    expect(reportsPath({ q: 'zen class', before: IDS[2] })).toBe(`/reports?limit=50&before=${IDS[2]}&q=zen+class`);
    expect(reportsPath({ scans: true })).toBe('/reports?limit=50&scans=1');
    expect(reportsPath({ scans: false })).toBe('/reports?limit=50');
  });
});

describe('daily scan reports in the report list (item 5)', () => {
  const MANUAL = '2026-12-10T10-00-00Z-mobile-000001';
  const SCAN = '2026-12-10T10-01-00Z-mobile-000002';
  let scanDir: string;
  let server: FastifyInstance;

  beforeAll(async () => {
    scanDir = await mkdtemp(path.join(tmpdir(), 'psi-api-scan-reports-'));
    // Each report keeps its runs' own address, so a rebuild (/reanalyze) writes it back to the same place.
    for (const [reportId, source] of [[MANUAL, undefined], [SCAN, 'scan']] as const) {
      const runs = [makeReport({ fetchTime: reportId })];
      const report = applyTargets(aggregateReports(runs, { reportId, runsRequested: 1 }));
      await saveReport({ ...report, ...(source ? { source } : {}) }, runs, scanDir);
    }
    server = buildServer({ store: new FileStore(scanDir) });
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
    await rm(scanDir, { recursive: true, force: true });
  });

  it('leaves them out by default and shows them with scans=1, tagged in the list entry', async () => {
    const plain = (await server.inject({ method: 'GET', url: '/reports' })).json();
    expect(ids(plain)).toEqual([MANUAL]);
    const all = (await server.inject({ method: 'GET', url: '/reports?scans=1' })).json();
    expect(ids(all)).toEqual([SCAN, MANUAL]);
    expect(all.reports[0]).toMatchObject({ reportId: SCAN, source: 'scan' });
    expect(all.reports[1]).not.toHaveProperty('source');
    expect((await server.inject({ method: 'GET', url: '/reports?scans=yes' })).statusCode).toBe(400);
    // A search shaped like a report id finds scan reports without the toggle (review #9): a pasted id, or a
    // date prefix both ids share. A page or text search still leaves them out.
    expect(ids((await server.inject({ method: 'GET', url: `/reports?q=${SCAN}` })).json())).toEqual([SCAN]);
    expect(ids((await server.inject({ method: 'GET', url: '/reports?q=2026-12-10t10' })).json())).toEqual([SCAN, MANUAL]);
    expect(ids((await server.inject({ method: 'GET', url: '/reports?q=mobile' })).json())).toEqual([MANUAL]);
    // The report itself still opens by its id (the Daily scan view links it).
    expect((await server.inject({ method: 'GET', url: `/report/${SCAN}` })).statusCode).toBe(200);
  });

  it('keeps a scan report one when /reanalyze rebuilds every report, and the sweep reaches it', async () => {
    const swept = (await server.inject({ method: 'POST', url: '/reanalyze', payload: { all: true, save: true } })).json();
    expect(swept.reanalyzed.map((row: { reportId: string }) => row.reportId).sort()).toEqual([MANUAL, SCAN]);
    expect(ids((await server.inject({ method: 'GET', url: '/reports' })).json())).toEqual([MANUAL]);
    expect(await new FileStore(scanDir).loadReport(SCAN)).toMatchObject({ source: 'scan' });
  });

  it('keeps a scan report one when the CLI rebuilds it (code review #8)', async () => {
    const before = process.env.PSI_DATA_DIR;
    process.env.PSI_DATA_DIR = scanDir;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await main(['--reanalyze'])).toBe(0);
    } finally {
      out.mockRestore();
      err.mockRestore();
      if (before === undefined) delete process.env.PSI_DATA_DIR;
      else process.env.PSI_DATA_DIR = before;
    }
    expect(await new FileStore(scanDir).loadReport(SCAN)).toMatchObject({ source: 'scan' });
    expect(ids((await server.inject({ method: 'GET', url: '/reports' })).json())).toEqual([MANUAL]);
  });

  it('counts only a search past the date as naming a report id, so a date search keeps scan reports hidden (code review #7)', async () => {
    expect(namesReportId('2026-12-10')).toBe(false);
    expect(namesReportId('2026-12-10t')).toBe(false);
    expect(namesReportId('2026-12-10t1')).toBe(true);
    expect(namesReportId(SCAN)).toBe(true);
    expect(namesReportId('mobile')).toBe(false);
    expect(namesReportId(undefined)).toBe(false);
    // A day's date finds that day's hand-measured report only; its time finds the scan report too.
    expect(ids((await server.inject({ method: 'GET', url: '/reports?q=2026-12-10' })).json())).toEqual([MANUAL]);
    expect(ids((await server.inject({ method: 'GET', url: `/reports?q=${SCAN}` })).json())).toEqual([SCAN]);
    expect(listFilter({ q: '2026-12-10' })).toMatchObject({ 'summary.source': { $ne: 'scan' } });
    expect(listFilter({ q: '2026-12-10t10' })).not.toHaveProperty(['summary.source']);
  });
});

describe('the MongoDB index check', () => {
  const all = {
    reports: [{ key: { _id: 1 } }, { key: { reportId: 1 }, unique: true }],
    runs: [{ key: { reportId: 1, index: 1 }, unique: true }],
    categories: [{ key: { reportId: 1 }, unique: true }],
    summaries: [{ key: { reportId: 1 }, unique: true }],
  };

  it('passes when every unique index the list and the ids need is there', () => {
    expect(missingIndexes(all)).toEqual([]);
    expect(REQUIRED_INDEXES).toHaveLength(4);
  });

  it('names each missing or non-unique one', () => {
    expect(missingIndexes({ ...all, runs: [] })).toEqual(['runs {"reportId":1,"index":1} (unique)']);
    expect(missingIndexes({ ...all, reports: [{ key: { reportId: 1 } }] })).toEqual(['reports {"reportId":1} (unique)']);
    expect(missingIndexes({})).toHaveLength(4);
    // A database the backfill has not reached yet: the summaries index is named.
    expect(missingIndexes({ ...all, summaries: [] })).toEqual(['summaries {"reportId":1} (unique)']);
  });
});
