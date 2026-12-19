/**
 * The daily scan on the dev MongoDB (#20), in the PSI-API-test database. Skipped
 * when MONGODB_URI is not set. GUVI bans deletes, so nothing is cleaned up: each
 * run uses scan days far in the future that no other run repeats, and turns off
 * the test pages an earlier run left on (`active: false`, never deleted).
 */
import 'dotenv/config';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { atomicUpsert, closeMongo, connectMongo, update } from '../src/db/mongo.js';
import { FileStore, type ReportStore } from '../src/report-store.js';
import { buildServer } from '../src/server.js';
import { DailyScan, LEASE_MS, MAX_TRIES, type MeasureResult } from '../src/scan/daily-scan.js';
import { GitHubError, type IssueClient } from '../src/scan/github.js';
import { istDate, istTime, nextDay, type ItemMetrics } from '../src/scan/rules.js';
import { addDays, digestWeek, weekMonday } from '../src/scan/digest.js';
import { SCAN_COLLECTIONS, ScanStore, type ScanPage } from '../src/scan/scan-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ALL = JSON.parse(readFileSync(path.join(here, 'fixtures', 'raw-all-categories-real.json'), 'utf8'));
const hasMongo = Boolean(process.env.MONGODB_URI);
const DAY = 24 * 60 * 60 * 1000;

/** A PSI stand-in: every call answers with the real fixture, one fresh analysis each. */
let calls = 0;
const fetchImpl = (async () => {
  const raw = JSON.parse(JSON.stringify(ALL));
  raw.lighthouseResult.fetchTime = new Date(Date.UTC(2026, 0, 1) + calls++ * 1000).toISOString();
  return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

/** GitHub as the tests see it: every call is kept, nothing is sent. */
class FakeIssues implements IssueClient {
  readonly repo = 'test/psi-api';
  constructor(readonly assignee: string | null = null) {}
  opened: Array<{ title: string; body: string; labels: string[]; assignees?: string[] }> = [];
  /** Numbers start after this. A test that looks issues up in the shared database's records sets its own. */
  base = 100;
  comments: Array<{ number: number; body: string }> = [];
  closed: number[] = [];
  async open(title: string, body: string, labels: string[], assignees?: string[]) {
    this.opened.push({ title, body, labels, ...(assignees?.length ? { assignees } : {}) });
    return { number: this.base + this.opened.length, url: `https://github.com/test/psi-api/issues/${this.base + this.opened.length}` };
  }
  async comment(number: number, body: string) {
    this.comments.push({ number, body });
  }
  /** Closes of issues this client had opened by then. */
  private closedOwn = new Set<number>();
  async close(number: number) {
    this.closed.push(number);
    // Ticks also close other days' alerts left open in the shared test database, often under the numbers this client
    // hands out later: only a close of a number it had already opened closes one of its own.
    if (number > this.base && number <= this.base + this.opened.length) this.closedOwn.add(number);
  }
  /** As GitHub's list: an open issue made by this client whose title starts with the prefix, lowest number first. */
  async findOpen(titlePrefix: string, _since?: Date, label?: string) {
    for (const [index, issue] of this.opened.entries()) {
      const number = this.base + 1 + index;
      if (!issue.title.startsWith(titlePrefix) || this.closedOwn.has(number)) continue;
      if (label && !issue.labels.includes(label)) continue;
      const state = (this as { state?: (n: number) => Promise<'open' | 'closed'> }).state;
      if (state && (await state.call(this, number)) === 'closed') continue;
      return { number, url: `https://github.com/test/psi-api/issues/${number}` };
    }
    return null;
  }
}

const metrics = (score: number, verdict: 'PASS' | 'FAIL' = 'PASS', lighthouseVersion: string | null = '13.6.0'): ItemMetrics => ({
  lighthouseVersion,
  score,
  scoreMin: score - 2,
  scoreMax: score + 2,
  lcp: 2500,
  tbt: 150,
  cls: 0.02,
  fcp: 1000,
  speedIndex: 2000,
  verdict,
});

// Each scan day is a dozen round trips to the dev MongoDB through the tunnel: the flow test runs 7 days.
describe.skipIf(!hasMongo)('the daily scan on the dev MongoDB', { timeout: 120_000 }, () => {
  // Its own settings document: a server pointed at PSI-API-test reads "daily" and must never see these tests switch it on.
  const store = new ScanStore(`test-${randomBytes(4).toString('hex')}`);
  let previousDb: string | undefined;
  let dir: string;
  // 07:30 IST on a random day between 2200 and about 7600. Nothing is ever deleted from the test
  // database, so the days earlier runs used pile up: a narrower range (it was 100,000 days) made a
  // test land on a day already scanned often enough to fail runNow once in a few runs.
  let clock: Date;
  const tag = randomBytes(4).toString('hex');
  const logs: string[] = [];
  const log = { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) };

  /** A scan whose worker never starts by itself: each test claims or drains on purpose, so nothing races it. */
  const scanWith = (issues: IssueClient | null, owner?: string) => {
    const scan = new DailyScan({ store, reports: new FileStore(dir), issues, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {}, owner });
    scan.wake = () => undefined;
    return scan;
  };

  /** Only this test's page is on, on mobile only. */
  async function onlyPage(name: string): Promise<string> {
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    const url = `https://www.guvi.in/scan-test-${tag}-${name}`;
    await store.addPage(url, 'A', 'test', clock);
    await store.saveSettings({ enabled: false, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
    return url;
  }

  /** One scan day: start it, then give every item (and any confirmation) the scores asked for. */
  async function scanDay(scan: DailyScan, offsetDays: number, score: number, confirmScore = score, verdict: 'PASS' | 'FAIL' = 'PASS', version: string | null | 'omit' = '13.6.0') {
    const start = clock;
    clock = new Date(start.getTime() + offsetDays * DAY);
    const started = await scan.runNow('test');
    // The whole answer on failure: which day, and why it did not start.
    expect(started).toMatchObject({ started: true });
    const { scanId } = started;
    for (;;) {
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      if (!item) break;
      const measured = metrics(item.kind === 'confirm' ? confirmScore : score, verdict, version === 'omit' ? null : version);
      // 'omit': a day as saved before versions were stored, with no version field at all.
      if (version === 'omit') delete measured.lighthouseVersion;
      const result: MeasureResult = { reportId: `${item.kind}-${scanId}`, metrics: measured };
      await scan.record(item, result);
    }
    await store.finishRunIfDone(scanId, clock);
    return scanId;
  }

  beforeAll(async () => {
    previousDb = process.env.PSI_MONGO_DB;
    process.env.PSI_MONGO_DB = 'PSI-API-test';
    await connectMongo();
    dir = await mkdtemp(path.join(tmpdir(), 'psi-api-scan-'));
  });

  beforeEach(() => {
    clock = new Date(Date.UTC(2200, 0, 1, 2, 0) + randomInt(0, 2_000_000) * DAY);
    logs.length = 0;
  });

  afterAll(async () => {
    await closeMongo();
    await rm(dir, { recursive: true, force: true });
    if (previousDb === undefined) delete process.env.PSI_MONGO_DB;
    else process.env.PSI_MONGO_DB = previousDb;
  });

  it('starts one scan a day when due, also after a restart or from a second process, mobile items first', async () => {
    const url = await onlyPage('once');
    await store.saveSettings({ enabled: true, strategies: ['mobile', 'desktop'], timeIst: '07:00' }, 'test', clock);
    const first = scanWith(null, `a-${tag}`);
    first.wake = () => undefined; // the tick only queues here: no PSI work
    const second = scanWith(null, `b-${tag}`);
    second.wake = () => undefined;

    // 06:59 IST: not due yet.
    const early = clock;
    clock = new Date(early.getTime() - 31 * 60 * 1000);
    await first.tick();
    expect(await store.run(istDate(clock))).toBeNull();

    clock = early;
    await Promise.all([first.tick(), second.tick()]);
    await first.tick(); // a restart ticks again
    const scanId = istDate(clock);
    const items = await store.items(scanId);
    expect(items.map((item) => `${item.url === url ? 'page' : 'other'} ${item.strategy}`)).toEqual(['page mobile', 'page desktop']);
    expect(await store.run(scanId)).toMatchObject({ status: 'running', trigger: 'schedule', total: 2 });
    // Run now on the same day starts nothing.
    expect((await second.runNow('someone')).started).toBe(false);
    await store.saveSettings({ enabled: false }, 'test', clock);
  });

  it('starts no scan while no page is on, so the day stays free', async () => {
    await onlyPage('none');
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
    const scan = scanWith(null, `none-${tag}`);
    await scan.tick();
    expect(await store.run(istDate(clock))).toBeNull();
    expect(await scan.runNow('test')).toMatchObject({ started: false, items: 0, reason: 'NO_PAGES' });
    expect(logs.filter((line) => line.includes('no page is on'))).toHaveLength(1);

    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const response = await app.inject({ method: 'POST', url: '/scan/run', headers: { 'content-type': 'application/json' }, payload: {} });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('NO_ACTIVE_PAGES');
    await app.close();
    await store.saveSettings({ enabled: false }, 'test', clock);
  });

  it('lets a day whose scan had no items start again, once, by Run now or the scheduler', async () => {
    const url = await onlyPage('empty-day');
    const scanId = istDate(clock);
    // The scan an older version created while no page was on: done, with no items.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'done', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: clock, total: 0, done: 0, failed: 0 });
    const scan = scanWith(null, `empty-${tag}`);
    expect(await scan.runNow('seo@guvi.in')).toMatchObject({ started: true, scanId, items: 1 });
    expect(await store.run(scanId)).toMatchObject({ status: 'running', trigger: 'manual', startedBy: 'seo@guvi.in', total: 1 });
    expect((await store.items(scanId)).map((item) => item.url)).toEqual([url]);
    // It now has items: a second Run now is refused as usual.
    expect(await scan.runNow('test')).toMatchObject({ started: false });

    // The scheduler restarts an empty day too, once a page is on.
    clock = new Date(clock.getTime() + 2 * 24 * 60 * 60 * 1000);
    const nextDay = istDate(clock);
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId: nextDay }, { status: 'done', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: clock, total: 0, done: 0, failed: 0 });
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
    await scan.tick();
    expect(await store.run(nextDay)).toMatchObject({ status: 'running', trigger: 'schedule', total: 1 });
    await store.saveSettings({ enabled: false }, 'test', clock);
  });

  it('returns an expired lease to the queue, and fails the item after 2 tries', async () => {
    await onlyPage('lease');
    const scan = scanWith(null, `lease-${tag}`);
    const { scanId } = await scan.runNow('test');
    const first = (await store.claim(scanId, 'crashed-process', clock, LEASE_MS))!;
    expect(first.tries).toBe(1);
    // Nobody else gets it while the lease holds.
    expect(await store.claim(scanId, 'other', clock, LEASE_MS)).toBeNull();

    clock = new Date(clock.getTime() + LEASE_MS + 1000);
    await store.expireLeases(scanId, clock, 2);
    const second = (await store.claim(scanId, 'crashed-again', clock, LEASE_MS))!;
    expect(second.tries).toBe(2);
    // The first owner's late result is not written over the second lease.
    expect(await store.finishItem(first, 'crashed-process', { reportId: 'late' })).toBe(false);

    clock = new Date(clock.getTime() + LEASE_MS + 1000);
    await store.expireLeases(scanId, clock, 2);
    expect((await store.items(scanId))[0]).toMatchObject({ status: 'failed', tries: 2 });
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', done: 0, failed: 1 });
  });

  it('recovers items a Retry queued when it could not reopen the scan, and never serves them under a done scan (code review #1)', async () => {
    await onlyPage('retry-recover');
    const scan = scanWith(null, `retry-recover-${tag}`);
    const { scanId } = await scan.runNow('test');
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const item = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
      await store.failItem(item, scan.owner, 'PSI timed out', MAX_TRIES, clock);
    }
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', failed: 1 });
    // A Retry whose first write landed (item queued) and whose second (reopen the scan) failed.
    await store.updateItems({ scanId, status: 'failed' }, { status: 'queued', tries: 0, error: null });
    // A worker serves only running scans: the queued item waits unseen, so it cannot be half-run.
    expect(await store.activeScanId(scanId)).not.toBe(scanId);
    // It still counts as needing a retry, and the next Retry reopens the scan.
    expect(await store.retryable(scanId, clock)).toBe(1);
    expect(await scan.retryToday('test')).toEqual({ scanId, items: 1 });
    expect(await store.run(scanId)).toMatchObject({ status: 'running' });
    expect(await store.claim(scanId, scan.owner, clock, LEASE_MS)).toMatchObject({ status: 'running', tries: 1 });
  });

  it('stops a retried day again when a newer day scan has started meanwhile (midnight)', async () => {
    await onlyPage('retry-midnight');
    const scan = scanWith(null, `retry-midnight-${tag}`);
    const { scanId } = await scan.runNow('test');
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const item = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
      await store.failItem(item, scan.owner, 'PSI timed out', MAX_TRIES, clock);
    }
    await store.finishRunIfDone(scanId, clock);
    // The next day's scan started while this Retry was on its way.
    const nextDay = istDate(new Date(clock.getTime() + DAY));
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId: nextDay }, { status: 'running', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: null, total: 1, done: 0, failed: 0 });
    expect(await store.retryItems(scanId, clock)).toBe(0);
    expect(await store.run(scanId)).toMatchObject({ status: 'stopped' });
  });

  it('starts one scan when two starts of the same day race, with no error (code review #4)', async () => {
    const url = await onlyPage('race');
    const scanId = istDate(clock);
    const item = () => ({
      scanId, url, group: 'A' as const, strategy: 'mobile' as const, kind: 'scan' as const, order: 0, status: 'queued' as const,
      tries: 0, leaseOwner: null, leaseUntil: null, reportId: null, error: null, createdAt: clock, startedAt: null, finishedAt: null,
      baseline: null, delta: null, drop: false,
    });
    const results = await Promise.all([
      store.createScan(scanId, [item()], 'manual', 'a', clock),
      store.createScan(scanId, [item()], 'schedule', 'scheduler', clock),
      store.createScan(scanId, [item()], 'manual', 'c', clock),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.items(scanId)).toHaveLength(1);
  });

  it('tries a failed repair again on the next tick (code review #3)', async () => {
    await onlyPage('repair-retry');
    const scanId = istDate(clock);
    // A scan cut off before its items were inserted.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'running', trigger: 'manual', startedBy: 'test', startedAt: clock, finishedAt: null, total: 1, done: 0, failed: 0 });
    // The first repair loses its connection while adding the items.
    let failures = 1;
    class FlakyStore extends ScanStore {
      override async addItems(...args: Parameters<ScanStore['addItems']>) {
        if (failures > 0) {
          failures -= 1;
          throw new Error('connection reset');
        }
        return super.addItems(...args);
      }
    }
    const flaky = new FlakyStore(`test-${tag}-repair`);
    await flaky.saveSettings({ strategies: ['mobile'] }, 'test', clock);
    const scan = new DailyScan({ store: flaky, reports: new FileStore(dir), issues: null, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {} });
    scan.wake = () => undefined;
    clock = new Date(clock.getTime() + 11 * 60 * 1000);
    // The failure is logged, and the rest of the tick still runs (third review #4).
    await scan.tick();
    expect(logs.some((line) => line.includes('repair failed: connection reset'))).toBe(true);
    expect(await store.items(scanId)).toHaveLength(0);
    // The claim was given back: the next tick repairs the scan.
    await scan.tick();
    expect(await store.items(scanId)).toHaveLength(1);
    expect(await store.run(scanId)).toMatchObject({ status: 'running', total: 1 });
  });

  it('lets the repair claim of a crashed process run out, so a later tick repairs the scan (code review #3)', async () => {
    await onlyPage('repair-lease');
    const scanId = istDate(clock);
    // A scan cut off before its items were inserted, whose repair claim was taken by a process that then died.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'running', trigger: 'manual', startedBy: 'test', startedAt: clock, finishedAt: null, total: 1, done: 0, failed: 0 });
    const crashedAt = new Date(clock.getTime() + 11 * 60 * 1000);
    await update('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { repairedAt: crashedAt });
    const own = new ScanStore(`test-${tag}-lease`);
    await own.saveSettings({ strategies: ['mobile'] }, 'test', clock);
    const scan = new DailyScan({ store: own, reports: new FileStore(dir), issues: null, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {} });
    scan.wake = () => undefined;
    // Within the lease: the claim still holds.
    clock = new Date(crashedAt.getTime() + 5 * 60 * 1000);
    await scan.tick();
    expect(await store.items(scanId)).toHaveLength(0);
    // Past it: a tick takes the claim over and repairs.
    clock = new Date(crashedAt.getTime() + 11 * 60 * 1000);
    await scan.tick();
    expect(await store.items(scanId)).toHaveLength(1);
  });

  it('repairs a scan from an earlier day that the worker still serves (code review #2, second review)', async () => {
    await onlyPage('repair-yesterday');
    const yesterday = istDate(clock);
    // Cut off near midnight: the scan is from the day before the one the clock is now in.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId: yesterday }, { status: 'running', trigger: 'manual', startedBy: 'test', startedAt: clock, finishedAt: null, total: 1, done: 0, failed: 0 });
    const own = new ScanStore(`test-${tag}-yesterday`);
    await own.saveSettings({ enabled: false, strategies: ['mobile'] }, 'test', clock);
    const scan = new DailyScan({ store: own, reports: new FileStore(dir), issues: null, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {} });
    scan.wake = () => undefined;
    clock = new Date(clock.getTime() + DAY);
    expect(await store.run(istDate(clock))).toBeNull();
    await scan.tick();
    expect(await store.items(yesterday)).toHaveLength(1);
    expect(await store.run(yesterday)).toMatchObject({ status: 'running', total: 1 });
  });

  it('does not finish a scan before all its items exist', async () => {
    await onlyPage('guard');
    const scanId = istDate(clock);
    // The window between creating the scan and inserting its items: another worker finds nothing open.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'running', trigger: 'manual', startedBy: 'test', startedAt: clock, finishedAt: null, total: 2, done: 0, failed: 0 });
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'running' });

    // The creator never came back: after 10 minutes one tick adds the planned items, and the scan can finish.
    const scan = scanWith(null);
    clock = new Date(clock.getTime() + 11 * 60 * 1000);
    // Two processes tick at once: only one of them repairs.
    await Promise.all([scan.tick(), scanWith(null).tick()]);
    const items = await store.items(scanId);
    expect(items.map((item) => `${item.strategy} ${item.status}`)).toEqual(['mobile queued']);
    expect(await store.run(scanId)).toMatchObject({ status: 'running', total: 1 });
    await scan.tick();
    expect(await store.items(scanId)).toHaveLength(1);
  });

  it('retries only the items a finished day left without a result, once it has finished', async () => {
    const kept = await onlyPage('retry-kept');
    const failing = `https://www.guvi.in/scan-test-${tag}-retry-failing`;
    await store.addPage(failing, 'B', 'test', clock);
    const scan = scanWith(null, `retry-${tag}`);
    expect((await scan.retryToday('test')).refused).toBe('NO_SCAN_TODAY');
    const { scanId } = await scan.runNow('test');
    expect((await scan.retryToday('test')).refused).toBe('SCAN_RUNNING');

    // One page gets its result; the other fails both tries.
    for (;;) {
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      if (!item) break;
      if (item.url === kept) await scan.record(item, { reportId: `kept-${scanId}`, metrics: metrics(90) });
      else await store.failItem(item, scan.owner, 'PSI timed out', MAX_TRIES, clock);
    }
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', done: 1, failed: 1 });
    expect(await store.retryable(scanId, clock)).toBe(1);

    // Retry: only the failed item goes back, with fresh tries; the kept result stays as it was.
    expect(await scan.retryToday('test')).toEqual({ scanId, items: 1 });
    expect(await store.run(scanId)).toMatchObject({ status: 'running' });
    const items = await store.items(scanId);
    expect(items.find((item) => item.url === failing)).toMatchObject({ status: 'queued', tries: 0, error: null });
    expect(items.find((item) => item.url === kept)).toMatchObject({ status: 'done', reportId: `kept-${scanId}` });
    expect((await scan.retryToday('test')).refused).toBe('SCAN_RUNNING');

    // The worker measures it; then every item has its result and there is nothing left to retry.
    await scan.drain();
    expect(await store.run(scanId)).toMatchObject({ status: 'done', done: 2, failed: 0 });
    expect((await scan.retryToday('test')).refused).toBe('NOTHING_TO_RETRY');
    expect(await store.run(scanId)).toMatchObject({ status: 'done' });

    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const retry = await app.inject({ method: 'POST', url: '/scan/retry', headers: { 'content-type': 'application/json' }, payload: {} });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error.code).toBe('NOTHING_TO_RETRY');
    expect((await app.inject({ method: 'GET', url: '/scan' })).json().retryable).toBe(0);
    await app.close();
  });

  it('tags every report the scan saved, its own and the one a second run confirmed against (item 5)', async () => {
    await onlyPage('tag-old');
    const scan = scanWith(null);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // A confirmed drop: the day has a scan item and a confirm item, each with its report.
    const dropDay = await scanDay(scan, 1, 70);
    const asked: string[] = [];
    const tagger = new DailyScan({
      store,
      reports: { tagScanReports: async (ids: string[]) => (asked.push(...ids), ids.length) } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log,
      now: () => clock,
    });
    const result = await tagger.tagOldScanReports('test');
    expect(asked).toEqual(expect.arrayContaining([`scan-${dropDay}`, `confirm-${dropDay}`]));
    expect(result).toEqual({ found: asked.length, tagged: asked.length });
    // No duplicates: a confirm item's scanReportId is its day's own report.
    expect(new Set(asked).size).toBe(asked.length);
    // A store that cannot tag (the file store): null, and the route answers 501.
    expect(await scanWith(null).tagOldScanReports('test')).toBeNull();
  });

  /** The scan switched on at 07:00 IST. The test clock starts at 07:30 IST. */
  const scanOn = () => store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
  const HOUR = 3600 * 1000;

  it('opens one alert for a scan stalled past its deadline, assigned to the owner, and closes it when the scan finishes (item 4)', async () => {
    await onlyPage('stalled');
    await scanOn();
    const issues = new FakeIssues('perf-owner');
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    // 10:30 IST: past 07:00 + 3 hours, and the item is still queued.
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    const mine = () => issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId));
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toMatchObject({ title: `Daily scan late: ${scanId} stuck at 0 of 1 items`, labels: ['scan-stalled'], assignees: ['perf-owner'] });
    expect(mine()[0]!.body).toContain('has 0 of 1 items done, 0 failed, 1 still queued or running');
    // One a day: the next tick opens no second alert.
    await scan.tick();
    expect(mine()).toHaveLength(1);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).toContain(scanId);
    // The scan finishes: the next tick comments and closes the alert.
    for (;;) {
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      if (!item) break;
      await scan.record(item, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    }
    await store.finishRunIfDone(scanId, clock);
    await scan.tick();
    expect(issues.comments.find((comment) => comment.body.startsWith(`The scan for ${scanId} finished`))?.body).toContain('1 done, 0 failed. Closing.');
    expect((await store.openAlerts()).map((alert) => alert.scanId)).not.toContain(scanId);
  });

  it('names a scan held open only by a second run past its deadline, not "stuck at 1 of 1" (review #6)', async () => {
    await onlyPage('stall-second-run');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // Day 4: the daily item drops, so a second run is queued; it never runs.
    clock = new Date(clock.getTime() + 24 * HOUR);
    const { scanId } = await scan.runNow('test');
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(70) });
    expect((await store.progress(scanId)).secondRuns).toBe(1);
    await scanOn();
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    const mine = issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId));
    expect(mine.map((opened) => opened.title)).toEqual([`Daily scan late: ${scanId} waiting on 1 second run`]);
    expect(mine[0]!.body).toContain('has 1 of 1 items done, 0 failed, 0 still queued or running');
    expect(mine[0]!.body).toContain('1 second run of a drop (same-day confirmation) still queued or running');
  });

  it('opens a "did not start" alert for a day with no page on, and closes it once the day has passed (item 4)', async () => {
    await onlyPage('not-started');
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    await scanOn();
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const day = istDate(clock);
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => opened.title === `Daily scan late: ${day} did not start`)).toHaveLength(1);
    // The next day: no scan ever ran for it, so its alert closes.
    clock = new Date(clock.getTime() + 24 * HOUR);
    await scan.tick();
    expect(issues.comments.some((comment) => comment.body === `No scan ran for ${day}. Closing; the next day's scan starts at its scan time.`)).toBe(true);
  });

  it('keeps a "did not start" alert open for a day with an empty run from older code, not closed as "finished: 0 done" (code review #1)', async () => {
    await onlyPage('empty-run-alert');
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    await scanOn();
    const day = istDate(clock);
    // The run an older version made while no page was on: done at once, with no items.
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId: day }, { status: 'done', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: clock, total: 0, done: 0, failed: 0 });
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => opened.title === `Daily scan late: ${day} did not start`)).toHaveLength(1);
    // The next minutes: still open, no "finished" comment.
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect((await store.openAlerts()).map((alert) => alert.scanId)).toContain(day);
    expect(issues.comments.some((comment) => comment.body.startsWith(`The scan for ${day} finished`))).toBe(false);
    // Once the day's window has ended: closed as a day no scan ran.
    clock = new Date(clock.getTime() + 24 * HOUR);
    await scan.tick();
    expect(issues.comments.some((comment) => comment.body === `No scan ran for ${day}. Closing; the next day's scan starts at its scan time.`)).toBe(true);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).not.toContain(day);
  });

  it('reports no day the scan was off for, and gives a day it was switched on during its full margin (review #1)', async () => {
    await onlyPage('switched-on');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // The scan is off all of day D. At 08:00 the next morning it is switched on: D's window is still open.
    const offDay = istDate(clock);
    clock = new Date(clock.getTime() + 24.5 * HOUR);
    const today = istDate(clock);
    await scanOn();
    expect((await store.settings()).enabledAt).toEqual(clock);
    await scan.tick(); // starts today's scan at 08:00
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(offDay))).toEqual([]);
    // Today's scan started at 08:00, not 07:00: at 10:30 it is not late yet (07:00 + 3h would be).
    clock = new Date(clock.getTime() + 2.5 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(today))).toEqual([]);
    // At 11:00 (08:00 + 3h), still stuck: late.
    clock = new Date(clock.getTime() + 0.5 * HOUR);
    await scan.tick();
    expect(issues.opened.map((opened) => opened.title)).toContain(`Daily scan late: ${today} stuck at 0 of 1 items`);
    // Saving again while on keeps the first switch-on time.
    const first = (await store.settings()).enabledAt;
    await scanOn();
    expect((await store.settings()).enabledAt).toEqual(first);
  });

  it('gives a scan started by moving the scan time earlier its full margin, not an alert at once (self-review #2)', async () => {
    await onlyPage('time-moved');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const day = istDate(clock);
    // On since 07:30 with a 23:00 scan time; today's scan has not run.
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '23:00' }, 'test', clock);
    // 10:30: the scan time moves to 07:00. The next tick starts today's scan; 07:00 + 3 hours has passed.
    clock = new Date(clock.getTime() + 3 * HOUR);
    await store.saveSettings({ timeIst: '07:00' }, 'test', clock);
    await scan.tick();
    const mine = () => issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(day)).map((opened) => opened.title);
    expect((await store.run(day))?.status).toBe('running');
    expect(mine()).toEqual([]);
    // 13:30, 3 hours after it started, still stuck: late.
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(mine()).toEqual([`Daily scan late: ${day} stuck at 0 of 1 items`]);
  });

  it('opens no alert for a run that finished on time and was reopened later by a second run (review #4)', async () => {
    await onlyPage('reopened');
    await scanOn();
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    // Finished at 08:00, well before the 10:00 deadline.
    clock = new Date(clock.getTime() + 0.5 * HOUR);
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', firstFinishedAt: clock });
    // At 14:00 a late second run reopens it, as Retry does: running again, past the deadline.
    clock = new Date(clock.getTime() + 6 * HOUR);
    const [day] = await store.items(scanId);
    const { _id, ...copy } = day!;
    await store.addItem({ ...copy, kind: 'confirm', status: 'queued', order: 100_000, reportId: null, finishedAt: null, createdAt: clock });
    expect(await store.run(scanId)).toMatchObject({ status: 'running', finishedAt: null, reopenedAt: clock });
    await scan.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId))).toEqual([]);
  });

  it('still alerts for a run reopened before its deadline that then hangs (code review #2)', async () => {
    await onlyPage('reopened-early');
    await scanOn();
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    // Finished at 08:00, then reopened at 08:30 (before the 10:00 deadline) by a second run that never runs.
    clock = new Date(clock.getTime() + 0.5 * HOUR);
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    clock = new Date(clock.getTime() + 0.5 * HOUR);
    const [day] = await store.items(scanId);
    const { _id, ...copy } = day!;
    await store.addItem({ ...copy, kind: 'confirm', status: 'queued', order: 100_000, reportId: null, finishedAt: null, createdAt: clock });
    // 10:30: still running past the deadline. Before the fix, finishing on time excused it all day.
    clock = new Date(clock.getTime() + 2 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId)).map((opened) => opened.title)).toEqual([
      `Daily scan late: ${scanId} waiting on 1 second run`,
    ]);
  });

  it('judges an empty run started again as a new scan, so it alerts if it then hangs (code review #3)', async () => {
    await onlyPage('restart-empty');
    await scanOn();
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // An empty run (no page was on, as older code made them) finished at 07:30, before the 10:00 deadline.
    const scanId = istDate(clock);
    await store.createScan(scanId, [], 'schedule', 'test', clock);
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', total: 0, firstFinishedAt: clock });
    // 08:00: a page is on and Run now starts it again. Its empty finish goes with it.
    clock = new Date(clock.getTime() + 0.5 * HOUR);
    expect(await scan.runNow('test')).toMatchObject({ started: true, scanId });
    expect(await store.run(scanId)).toMatchObject({ status: 'running', total: 1, firstFinishedAt: null, reopenedAt: null });
    // 11:00, still stuck: late. Before the fix the empty finish at 07:30 excused it all day.
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId)).map((opened) => opened.title)).toEqual([
      `Daily scan late: ${scanId} stuck at 0 of 1 items`,
    ]);
    // It finishes: the first finish is recorded again.
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    expect(await store.run(scanId)).toMatchObject({ status: 'done', firstFinishedAt: clock });
  });

  it('posts the closing comment once when closing the alert fails and is tried again (code review #1)', async () => {
    await onlyPage('stall-close-retry');
    await scanOn();
    // This alert's issue gets a number of its own, and only its close fails (twice): other days' alerts left
    // open in the shared test database are closed by these ticks too, and must not use up the failures.
    const own = randomInt(1_000_000, 2_000_000);
    let closeFailures = 2;
    class FlakyClose extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        const opened = await super.open(title, body, labels, assignees);
        // The late-scan alert only: any other issue the ticks open (a weekly digest) keeps its usual number.
        return labels.includes('scan-stalled') ? { number: own, url: `https://github.com/test/psi-api/issues/${own}` } : opened;
      }
      override async close(number: number) {
        if (number === own && closeFailures > 0) {
          closeFailures -= 1;
          throw new Error('GitHub 502');
        }
        return super.close(number);
      }
    }
    const issues = new FlakyClose();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((issue) => issue.title.includes(scanId))).toHaveLength(1);
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    // The first close fails. The next minute does not try again: the close lease holds for 10 minutes (PR #25 review).
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect(closeFailures).toBe(1);
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect(closeFailures).toBe(1);
    // Once the lease ends it is tried again (and fails), then again, and closes: one comment, not three.
    for (let n = 0; n < 2; n++) {
      clock = new Date(clock.getTime() + 11 * 60_000);
      await scan.tick();
    }
    expect(closeFailures).toBe(0);
    expect(issues.closed.filter((number) => number === own)).toHaveLength(1);
    expect(issues.comments.filter((comment) => comment.number === own)).toHaveLength(1);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).not.toContain(scanId);
  });

  /** Moves the test clock to the next Monday (or keeps it, on a Monday), same time of day. */
  const toMonday = () => {
    while (weekMonday(clock) !== istDate(clock)) clock = new Date(clock.getTime() + DAY);
    return istDate(clock);
  };

  it('opens one weekly digest after Monday\'s scan, assigned to the owner, and closes last week\'s when the next opens (item 8)', async () => {
    const url = await onlyPage('digest');
    const issues = new FakeIssues('perf-owner');
    const scan = scanWith(issues);
    // The week before: Monday M passes. This week: passes twice, then fails on Thursday (a confirmed drop, a perf issue).
    const m = toMonday();
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 91);
    await scanDay(scan, 1, 89);
    const dropDay = await scanDay(scan, 1, 40, 40, 'FAIL');
    const drops = issues.opened.filter((opened) => opened.labels.includes('perf-drop'));
    expect(drops).toHaveLength(1);
    // Switched on before next Monday's scan time (no tick until then). Monday, 07:30 IST: its scan runs (failing
    // again) and finishes, and the next tick opens the digest.
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
    const monday = await scanDay(scan, 4, 40, 40, 'FAIL');
    expect(monday).toBe(addDays(m, 7));
    const digests = () => issues.opened.filter((opened) => opened.labels.includes('scan-digest'));
    // Just finished: it waits, as a second run or a Retry may reopen the scan at once (code review #3).
    await scan.tick();
    expect(digests()).toEqual([]);
    clock = new Date(clock.getTime() + 10 * 60 * 1000);
    await scan.tick();
    expect(digests()).toHaveLength(1);
    const firstOpenedAt = clock;
    const [digest] = digests();
    expect(digest).toMatchObject({ title: `Weekly scan digest: ${addDays(m, 1)} to ${monday}`, assignees: ['perf-owner'] });
    expect(digest!.body).toContain('| A | mobile | 0 | 1 | -1 |');
    expect(digest!.body).toContain(`Failing now, passing the week before: ${new URL(url).pathname} (mobile).`);
    expect(digest!.body).toContain(`${new URL(url).pathname} (mobile), drop on ${dropDay}`);
    // "Not counted" or "none": other test runs leave counted days in the shared test database.
    expect(digest!.body).toMatch(/\*\*PSI calls:\*\* (not counted|none) in these 7 days/);
    expect(await store.digest(monday)).toMatchObject({ state: 'open', isoWeek: expect.stringMatching(/^\d{4}-W\d{2}$/) });
    const first = 100 + issues.opened.indexOf(digest!) + 1;
    // One a week: later ticks that week open no other.
    clock = new Date(clock.getTime() + 2 * DAY);
    await scan.tick();
    expect(digests()).toHaveLength(1);
    // The Monday after: its digest opens and links last week's, which closes.
    const next = await scanDay(scan, 5, 40, 40, 'FAIL');
    expect(weekMonday(clock)).toBe(next);
    clock = new Date(clock.getTime() + 10 * 60 * 1000);
    await scan.tick();
    expect(digests()).toHaveLength(2);
    expect(digests()[1]!.body).toContain(`- Last week's digest: #${first}, which closes as this one opens.`);
    // Its issues start where last week's digest ended (code review #2).
    expect(digests()[1]!.body).toContain(`- Opened since ${istDate(firstOpenedAt)} ${istTime(firstOpenedAt)} IST`);
    expect(issues.closed).toContain(first);
    expect(await store.digest(monday)).toMatchObject({ state: 'closed' });
  });

  it('waits for Monday\'s scan or its late-scan deadline, and only logs, once, with the issue flow off (item 8)', async () => {
    await onlyPage('digest-off');
    // No page on: Monday has no scan at all.
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    const monday = toMonday();
    // Switched on the day before.
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', new Date(clock.getTime() - DAY));
    const scan = scanWith(null);
    const due = () => logs.filter((line) => line.startsWith(`daily scan: the weekly digest for ${addDays(monday, -6)} to ${monday} is due`));
    // 07:30: no scan, but the deadline (10:00) is still ahead.
    await scan.tick();
    expect(due()).toEqual([]);
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    await scan.tick();
    expect(due()).toHaveLength(1);
    expect(due()[0]).toContain('the perf issue flow is off (GITHUB_ISSUES_TOKEN is not set), so no digest opens');
    expect(await store.digest(monday)).toBeNull();
  });

  /** Monday's scan, run and finished at the test clock's time (07:30 IST), with the scan on since the day before. */
  const scanMonday = async (scan: DailyScan, name: string) => {
    await onlyPage(name);
    const monday = toMonday();
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', new Date(clock.getTime() - DAY));
    const { scanId } = await scan.runNow('test');
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `digest-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    return monday;
  };

  it('records a digest GitHub made although its reply was lost, instead of opening a second (item 8 code review #1)', async () => {
    let lose = 1;
    class LostReply extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        const opened = await super.open(title, body, labels, assignees);
        if (labels.includes('scan-digest') && lose-- > 0) throw new Error('GitHub POST /issues: 502 Bad Gateway');
        return opened;
      }
    }
    const issues = new LostReply();
    const scan = scanWith(issues);
    const monday = await scanMonday(scan, 'digest-lost-reply');
    const digests = () => issues.opened.filter((opened) => opened.labels.includes('scan-digest'));
    // Settled 10 minutes after the scan finished: the digest is made on GitHub, but the reply is lost.
    clock = new Date(clock.getTime() + 11 * 60_000);
    const firstTry = clock;
    await scan.tick();
    expect(digests()).toHaveLength(1);
    expect(await store.digest(monday)).toMatchObject({ state: 'opening' });
    // The claim is kept: the next minutes open no second digest.
    for (let n = 0; n < 3; n++) {
      clock = new Date(clock.getTime() + 60_000);
      await scan.tick();
    }
    expect(digests()).toHaveLength(1);
    // Once the claim ends, the digest GitHub made is found by its title and recorded.
    clock = new Date(clock.getTime() + 10 * 60_000);
    await scan.tick();
    expect(digests()).toHaveLength(1);
    // Opened at the first try, not when found: next week's perf issues count from then (second review #3).
    expect(await store.digest(monday)).toMatchObject({ state: 'open', issueNumber: 101 + issues.opened.indexOf(digests()[0]!), openedAt: firstTry });
  });

  it('records a found digest as opened at the try that made it, not the first try (code review 19 Dec #4)', async () => {
    let tries = 0;
    class SecondTryLost extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        if (!labels.includes('scan-digest')) return super.open(title, body, labels, assignees);
        tries += 1;
        // The first try fails before GitHub makes anything; the second makes the issue and loses the reply.
        if (tries === 1) throw new Error('GitHub POST /issues: 500 Internal Server Error');
        const opened = await super.open(title, body, labels, assignees);
        if (tries === 2) throw new Error('GitHub POST /issues: 502 Bad Gateway');
        return opened;
      }
    }
    const issues = new SecondTryLost();
    const scan = scanWith(issues);
    const monday = await scanMonday(scan, 'digest-second-try');
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    clock = new Date(clock.getTime() + 11 * 60_000);
    const secondTry = clock;
    await scan.tick();
    expect(tries).toBe(2);
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    // Found, not opened again, and opened when the second try built it: next week's digest counts from there.
    expect(tries).toBe(2);
    expect(await store.digest(monday)).toMatchObject({ state: 'open', openedAt: secondTry, triedAt: secondTry });
  });

  it('tries a digest whose open failed late on Sunday again after midnight, before the next Monday\'s scan time (code review 19 Dec #2)', async () => {
    await onlyPage('digest-sunday');
    const monday = toMonday();
    const nextMonday = addDays(monday, 7);
    // The week's digest: claimed on Sunday at 23:55, its open failed (GitHub made nothing).
    await store.claimDigest(monday, digestWeek(monday), new Date(Date.parse(`${addDays(monday, 6)}T23:55:00+05:30`)), 10 * 60_000);
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // 00:06 on the next Monday, before its scan time: the claim has ended, so the week's digest is tried again and
    // opens, instead of being marked skipped; next week's does not open before its own scan.
    clock = new Date(Date.parse(`${nextMonday}T00:06:00+05:30`));
    try {
      await scan.tick();
      const digests = issues.opened.filter((opened) => opened.labels.includes('scan-digest'));
      expect(digests.map((opened) => opened.title)).toEqual([`Weekly scan digest: ${addDays(monday, -6)} to ${monday}`]);
      expect(await store.digest(monday)).toMatchObject({ state: 'open' });
      // A check only: next week's has no record before its own scan, on this code as on the code before.
      expect(await store.digest(nextMonday)).toBeNull();
    } finally {
      // Back to 07:30, the time of day the other tests start from, a week on: no later test meets this one's days.
      clock = new Date(Date.parse(`${addDays(nextMonday, 7)}T07:30:00+05:30`));
    }
  });

  it('lists no result only for the pages the week\'s scans tried, not a page or strategy added after them (code review 19 Dec #3)', async () => {
    const first = await onlyPage('digest-tried');
    const second = `https://www.guvi.in/scan-test-${tag}-digest-tried-2`;
    await store.addPage(second, 'A', 'test', clock);
    const monday = toMonday();
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', new Date(clock.getTime() - DAY));
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    // One page gets its result; the other is tried and never finishes.
    const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
    await scan.record(item!, { reportId: `digest-${scanId}`, metrics: metrics(90) });
    const unfinished = item!.url === first ? second : first;
    // After the scan: desktop and a third page are added.
    await store.saveSettings({ strategies: ['mobile', 'desktop'] }, 'test', clock);
    await store.addPage(`https://www.guvi.in/scan-test-${tag}-digest-tried-3`, 'A', 'test', clock);
    // Past the scan's own deadline (3 hours from 07:30), the digest opens and names Monday as not finished.
    clock = new Date(clock.getTime() + 3 * HOUR + 60_000);
    await scan.tick();
    const [digest] = issues.opened.filter((opened) => opened.labels.includes('scan-digest'));
    expect(digest!.body).toContain(`No result in these 7 days: ${new URL(unfinished).pathname} (mobile).`);
    // On the "No result" line only: the body's open perf issues come from the shared test database.
    expect(digest!.body).not.toMatch(/No result in these 7 days:[^\n]*(\(desktop\)|digest-tried-3)/);
  });

  it('keeps a scanned week\'s digest when the scan is switched off and on again after Monday\'s scan (second review #2)', async () => {
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const monday = await scanMonday(scan, 'digest-off-on');
    clock = new Date(clock.getTime() + 5 * 60_000);
    await store.saveSettings({ enabled: false }, 'test', clock);
    clock = new Date(clock.getTime() + 60_000);
    // On again: its enabledAt is now after Monday's scan time.
    await store.saveSettings({ enabled: true }, 'test', clock);
    clock = new Date(clock.getTime() + 5 * 60_000);
    await scan.tick();
    expect(issues.opened.filter((opened) => opened.labels.includes('scan-digest'))).toHaveLength(1);
    expect(await store.digest(monday)).toMatchObject({ state: 'open' });
  });

  it('settles an earlier week\'s digest whose open failed late in its week: found and recorded, or skipped (second review #4)', async () => {
    await onlyPage('digest-stale');
    const monday = toMonday();
    const issues = new FakeIssues();
    // Two earlier weeks whose last try was 20 minutes ago: GitHub made the first's issue, not the second's.
    const made = addDays(monday, -7);
    const missing = addDays(monday, -14);
    const tried = new Date(clock.getTime() - 20 * 60_000);
    await store.claimDigest(made, digestWeek(made), tried, 10 * 60_000);
    await store.claimDigest(missing, digestWeek(missing), tried, 10 * 60_000);
    const madeIssue = await issues.open(`Weekly scan digest: ${addDays(made, -6)} to ${made}`, 'body', ['scan-digest']);
    await scanWith(issues).tick();
    expect(await store.digest(made)).toMatchObject({ state: 'open', issueNumber: madeIssue.number, openedAt: tried });
    expect(await store.digest(missing)).toMatchObject({ state: 'skipped' });
  });

  it('finds a digest GitHub made without its label, so it neither opens a second nor marks the week skipped (fourth review #1)', async () => {
    await onlyPage('digest-unlabelled');
    const monday = toMonday();
    const issues = new FakeIssues();
    const old = addDays(monday, -7);
    const tried = new Date(clock.getTime() - 20 * 60_000);
    await store.claimDigest(old, digestWeek(old), tried, 10 * 60_000);
    // Opened with no label, as open() leaves it when GitHub refuses the label.
    const unlabelled = await issues.open(`Weekly scan digest: ${addDays(old, -6)} to ${old}`, 'body', []);
    await scanWith(issues).tick();
    expect(await store.digest(old)).toMatchObject({ state: 'open', issueNumber: unlabelled.number });
  });

  it('leaves an earlier week\'s digest opening when its lookup fails, and still opens this week\'s (third review #2, #5)', async () => {
    const lookups: string[] = [];
    class LookupDown extends FakeIssues {
      override async findOpen(titlePrefix: string, since?: Date, label?: string) {
        lookups.push(titlePrefix);
        if (titlePrefix.endsWith(` to ${old}`)) throw new Error('GitHub GET /issues: no answer in 30 s');
        return super.findOpen(titlePrefix, since, label);
      }
    }
    const issues = new LookupDown();
    const scan = scanWith(issues);
    const monday = await scanMonday(scan, 'digest-stale-down');
    const old = addDays(monday, -7);
    await store.claimDigest(old, digestWeek(old), new Date(clock.getTime() - 20 * 60_000), 10 * 60_000);
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    expect(lookups.some((title) => title.endsWith(` to ${old}`))).toBe(true);
    expect(await store.digest(old)).toMatchObject({ state: 'opening' });
    expect(issues.opened.filter((opened) => opened.labels.includes('scan-digest'))).toHaveLength(1);
    expect(await store.digest(monday)).toMatchObject({ state: 'open' });
  });

  it('tries a failing close of an earlier digest every 10 minutes, not every minute (second review #5)', async () => {
    await onlyPage('digest-close-lease');
    const monday = toMonday();
    const lastMonday = addDays(monday, -7);
    const failing = randomInt(1_000_000, 2_000_000);
    await store.claimDigest(lastMonday, digestWeek(lastMonday), clock, 60_000);
    await store.markDigestOpen(lastMonday, failing, `https://github.com/test/psi-api/issues/${failing}`, clock);
    await store.claimDigest(monday, digestWeek(monday), clock, 60_000);
    await store.markDigestOpen(monday, failing + 1, `https://github.com/test/psi-api/issues/${failing + 1}`, clock);
    let tries = 0;
    class NoAccess extends FakeIssues {
      override async close(number: number) {
        if (number === failing) {
          tries += 1;
          throw new GitHubError(404, `GitHub PATCH /issues/${failing}: 404 Not Found`);
        }
        return super.close(number);
      }
    }
    const scan = scanWith(new NoAccess());
    await scan.tick();
    expect(tries).toBe(1);
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect(tries).toBe(1);
    clock = new Date(clock.getTime() + 10 * 60_000);
    await scan.tick();
    expect(tries).toBe(2);
    expect(await store.digest(lastMonday)).toMatchObject({ state: 'open' });
  });

  it('waits for a late-started Monday scan\'s own deadline before a digest that calls it unfinished (item 8 code review #4)', async () => {
    await onlyPage('digest-late-start');
    const monday = toMonday();
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', new Date(clock.getTime() - DAY));
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const digests = () => issues.opened.filter((opened) => opened.labels.includes('scan-digest'));
    // The server is back at 09:00: Monday's scan starts then, 2 hours after its scan time, and hangs.
    clock = new Date(clock.getTime() + 1.5 * HOUR);
    await scan.tick();
    expect(await store.run(monday)).toMatchObject({ status: 'running' });
    // 10:01: past the scan time's deadline, but the scan's own (12:00) is ahead: no digest yet.
    clock = new Date(clock.getTime() + 61 * 60_000);
    await scan.tick();
    expect(digests()).toEqual([]);
    // 12:01: its own deadline has passed, so the digest opens and names Monday as not finished.
    clock = new Date(clock.getTime() + 2 * HOUR);
    await scan.tick();
    expect(digests()).toHaveLength(1);
    expect(digests()[0]!.body).toContain(`${monday} (not finished)`);
  });

  it('records a last week\'s digest gone on GitHub (410) as closed, instead of trying it every minute (item 8 code review #5)', async () => {
    await onlyPage('digest-gone');
    const monday = toMonday();
    const lastMonday = addDays(monday, -7);
    const gone = randomInt(1_000_000, 2_000_000);
    await store.claimDigest(lastMonday, digestWeek(lastMonday), clock, 60_000);
    await store.markDigestOpen(lastMonday, gone, `https://github.com/test/psi-api/issues/${gone}`, clock);
    await store.claimDigest(monday, digestWeek(monday), clock, 60_000);
    await store.markDigestOpen(monday, gone + 1, `https://github.com/test/psi-api/issues/${gone + 1}`, clock);
    class Gone extends FakeIssues {
      override async close(number: number) {
        if (number === gone) throw new GitHubError(410, `GitHub PATCH /issues/${gone}: 410 This issue was deleted`);
        return super.close(number);
      }
    }
    const issues = new Gone();
    await scanWith(issues).tick();
    expect(await store.digest(lastMonday)).toMatchObject({ state: 'closed' });
    expect(await store.digest(monday)).toMatchObject({ state: 'open' });
    expect(logs).toContain(`daily scan: weekly digest #${gone} of ${lastMonday} is gone on GitHub (GitHub PATCH /issues/${gone}: 410 This issue was deleted); recorded closed`);
  });

  it('still opens the digest of a scanned week when the scan is switched off before it opens (item 8 code review #6)', async () => {
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const monday = await scanMonday(scan, 'digest-switched-off');
    // Switched off a few minutes after Monday's scan finished, before the digest settles.
    clock = new Date(clock.getTime() + 5 * 60_000);
    await store.saveSettings({ enabled: false }, 'test', clock);
    clock = new Date(clock.getTime() + 6 * 60_000);
    await scan.tick();
    expect(issues.opened.filter((opened) => opened.labels.includes('scan-digest'))).toHaveLength(1);
    expect(await store.digest(monday)).toMatchObject({ state: 'open' });
  });

  it('opens no digest for a week the scan was switched on after Monday\'s scan time (item 8)', async () => {
    await onlyPage('digest-late-on');
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    const monday = toMonday();
    // Switched on Wednesday: Monday's deadline is long past, but this week gets no digest.
    clock = new Date(clock.getTime() + 2 * DAY);
    await store.saveSettings({ enabled: true, strategies: ['mobile'], timeIst: '07:00' }, 'test', clock);
    const issues = new FakeIssues();
    await scanWith(issues).tick();
    expect(issues.opened.filter((opened) => opened.labels.includes('scan-digest'))).toEqual([]);
    expect(await store.digest(monday)).toBeNull();
  });

  it('judges a late-started run by its own deadline, finished on time or not, after a Retry or a late second run (PR #25 review)', async () => {
    // Scan time 07:00, 3 hours, the run started at 09:00: its own deadline is 12:00, not 10:00.
    const cases = [
      // Finished at 11:00, before its own deadline, reopened at 12:30: on time, no alert (before: a false alert).
      { reopen: 'retry', finishAt: 3.5, reopenAt: 5, checkAt: 5.1, alert: false },
      { reopen: 'second run', finishAt: 3.5, reopenAt: 5, checkAt: 5.1, alert: false },
      // Finished at 09:45, reopened at 11:00, before its own deadline, and hangs: late at 12:00 (before: no alert).
      { reopen: 'retry', finishAt: 2.25, reopenAt: 3.5, checkAt: 4.6, alert: true },
      { reopen: 'second run', finishAt: 2.25, reopenAt: 3.5, checkAt: 4.6, alert: true },
    ] as const;
    for (const [n, step] of cases.entries()) {
      await onlyPage(`late-start-${n}`);
      const issues = new FakeIssues();
      const scan = scanWith(issues);
      await scanOn();
      // 07:30 is the test clock's time of day: 09:00 is 1.5 hours on.
      const morning = clock.getTime();
      const at = (hoursAfter730: number) => new Date(morning + hoursAfter730 * HOUR);
      clock = at(1.5);
      const { scanId } = await scan.runNow('test');
      clock = at(step.finishAt);
      for (;;) {
        const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
        if (!item) break;
        if (step.reopen === 'retry') await store.failItem(item, scan.owner, 'PSI timed out', MAX_TRIES, clock);
        else await scan.record(item, { reportId: `scan-${scanId}`, metrics: metrics(90) });
      }
      await store.finishRunIfDone(scanId, clock);
      expect(await store.run(scanId)).toMatchObject({ status: 'done', firstFinishedAt: clock });
      clock = at(step.reopenAt);
      if (step.reopen === 'retry') {
        expect(await scan.retryToday('test')).toMatchObject({ items: 1 });
      } else {
        const [day] = await store.items(scanId);
        const { _id, ...copy } = day!;
        await store.addItem({ ...copy, kind: 'confirm', status: 'queued', order: 100_000, reportId: null, finishedAt: null, createdAt: clock });
      }
      expect(await store.run(scanId)).toMatchObject({ status: 'running', reopenedAt: clock });
      clock = at(step.checkAt);
      await scan.tick();
      const mine = issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId));
      expect({ ...step, alerts: mine.length }).toEqual({ ...step, alerts: step.alert ? 1 : 0 });
      // The issue names the run's own deadline.
      if (step.alert) expect(mine[0]!.body).toContain(`was not done by ${scanId} 12:00 IST, 3 hours after it started.`);
      // The next case, on the next day.
      clock = new Date(morning + DAY);
    }
  });

  it('keeps the claim when GitHub may have made the issue, and records that issue instead of opening another (PR #25 review)', async () => {
    await onlyPage('lost-reply');
    await scanOn();
    // GitHub makes the issue, then the reply is lost (a 502 after the write).
    let lose = 1;
    class LostReply extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        const opened = await super.open(title, body, labels, assignees);
        if (lose-- > 0) throw new Error('GitHub POST /issues: 502 Bad Gateway');
        return opened;
      }
    }
    const issues = new LostReply();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    const mine = () => issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId));
    expect(mine()).toHaveLength(1);
    // The next minutes open nothing: the claim is kept, not given back (before: one more issue every minute).
    for (let n = 0; n < 3; n++) {
      clock = new Date(clock.getTime() + 60_000);
      await scan.tick();
    }
    expect(mine()).toHaveLength(1);
    // Once the claim ends, the issue GitHub made is found and recorded, and no second one opens.
    clock = new Date(clock.getTime() + 10 * 60_000);
    await scan.tick();
    expect(mine()).toHaveLength(1);
    const number = 101 + issues.opened.indexOf(mine()[0]!);
    expect((await store.openAlerts()).find((alert) => alert.scanId === scanId)).toMatchObject({ issueNumber: number });
    expect(logs).toContain(`daily scan ${scanId}: found late-scan issue #${number} from an earlier try, and recorded it`);
  });

  /** Finishes a run's items now, each with a good result. */
  const finishRun = async (scan: DailyScan, scanId: string) => {
    for (;;) {
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      if (!item) break;
      await scan.record(item, { reportId: `stale-${scanId}`, metrics: metrics(90) });
    }
    await store.finishRunIfDone(scanId, clock);
  };

  it('closes the issue of an alert whose reply was lost when its scan then finished within the claim (PR #25 follow-up)', async () => {
    await onlyPage('stale-alert-made');
    await scanOn();
    let lose = 1;
    class LostReply extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        const opened = await super.open(title, body, labels, assignees);
        if (lose-- > 0) throw new Error('GitHub POST /issues: no answer in 30 s');
        return opened;
      }
    }
    const issues = new LostReply();
    issues.base = randomInt(1_000_000, 2_000_000);
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    // Made on GitHub, but the alert stays opening.
    expect(issues.opened.filter((opened) => opened.title.includes(scanId))).toHaveLength(1);
    expect(await store.alert(scanId)).toMatchObject({ state: 'opening' });
    // The scan finishes within the claim: the open check no longer retakes it.
    clock = new Date(clock.getTime() + 5 * 60_000);
    await finishRun(scan, scanId);
    await scan.tick();
    expect(await store.alert(scanId)).toMatchObject({ state: 'opening' });
    // Once the claim ends, the issue is found, recorded and closed with its comment.
    clock = new Date(clock.getTime() + 10 * 60_000);
    await scan.tick();
    const number = issues.base + 1;
    expect(await store.alert(scanId)).toMatchObject({ state: 'closed', issueNumber: number });
    expect(issues.closed).toContain(number);
    expect(issues.comments.find((comment) => comment.number === number)?.body).toContain(`The scan for ${scanId} finished`);
    expect(issues.opened.filter((opened) => opened.title.includes(scanId))).toHaveLength(1);
  });

  it('records a found issue only while the alert is still opening (item 5 self-review #5)', async () => {
    const day = istDate(clock);
    await store.claimAlert(day, clock, 10 * 60_000);
    await store.markAlertDropped(day, clock);
    // Another process closed it meanwhile: a late recording leaves it closed.
    await store.markAlertOpen(day, 7, 'https://github.com/test/psi-api/issues/7', clock, true);
    expect(await store.alert(day)).toMatchObject({ state: 'closed', issueNumber: null });
  });

  it('closes, with no issue, an alert that never opened once its scan finished, and keeps one whose scan still runs (PR #25 follow-up)', async () => {
    await onlyPage('stale-alert-none');
    await scanOn();
    class Refused extends FakeIssues {
      override async open(): Promise<never> {
        throw new GitHubError(403, 'GitHub POST /issues: 403 Resource not accessible by integration');
      }
    }
    const issues = new Refused();
    issues.base = randomInt(1_000_000, 2_000_000);
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(await store.alert(scanId)).toMatchObject({ state: 'opening' });
    // Still running past the claim: left for the open check, which tries again.
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    expect(await store.alert(scanId)).toMatchObject({ state: 'opening' });
    // Finished: once the claim ends, nothing is found, and the alert closes with no issue.
    await finishRun(scan, scanId);
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    expect(await store.alert(scanId)).toMatchObject({ state: 'closed', issueNumber: null });
    expect(issues.closed.filter((number) => number > issues.base)).toEqual([]);
  });

  it('closes the alert of an issue gone on GitHub (410), on the comment or the close, instead of trying it for good', async () => {
    // The comment answers 410 (deleted); or the comment is posted and the close answers 410 (Issues turned off),
    // which closes the alert too, with GitHub's reason in the log (code review #2, #5).
    const cases = [
      { gone: 'comment', reason: '410 This issue was deleted' },
      { gone: 'close', reason: '410 Issues are disabled for this repo' },
    ] as const;
    const morning = clock.getTime();
    for (const [n, step] of cases.entries()) {
      clock = new Date(morning + n * DAY);
      await onlyPage(`gone-issue-${n}`);
      await scanOn();
      const own = randomInt(1_000_000, 2_000_000);
      class Gone extends FakeIssues {
        override async open(title: string, body: string, labels: string[], assignees?: string[]) {
          await super.open(title, body, labels, assignees);
          return { number: own, url: `https://github.com/test/psi-api/issues/${own}` };
        }
        override async comment(number: number, body: string) {
          if (number === own && step.gone === 'comment') throw new GitHubError(410, `GitHub POST /issues/${own}/comments: ${step.reason}`);
          return super.comment(number, body);
        }
        override async close(number: number) {
          if (number === own && step.gone === 'close') throw new GitHubError(410, `GitHub PATCH /issues/${own}: ${step.reason}`);
          return super.close(number);
        }
      }
      const issues = new Gone();
      const scan = scanWith(issues);
      const { scanId } = await scan.runNow('test');
      clock = new Date(clock.getTime() + 3 * HOUR);
      await scan.tick();
      expect((await store.openAlerts()).map((alert) => alert.scanId)).toContain(scanId);
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      await scan.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
      await store.finishRunIfDone(scanId, clock);
      clock = new Date(clock.getTime() + 60_000);
      await scan.tick();
      expect({ ...step, open: (await store.openAlerts()).some((alert) => alert.scanId === scanId) }).toEqual({ ...step, open: false });
      expect(issues.closed).not.toContain(own);
      expect(issues.comments.filter((comment) => comment.number === own)).toHaveLength(step.gone === 'close' ? 1 : 0);
      expect(logs.find((line) => line.startsWith(`daily scan ${scanId}: late-scan issue #${own} is gone on GitHub`))).toContain(`${step.reason}); alert closed`);
    }
  });

  it('keeps the claim when GitHub refuses the issue too, and tries again after 10 minutes, not every minute (item 5 code review #2)', async () => {
    await onlyPage('refused');
    await scanOn();
    let refuse = 1;
    class Refuses extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        if (refuse-- > 0) throw new GitHubError(403, 'GitHub POST /issues: 403 Resource not accessible by integration');
        return super.open(title, body, labels, assignees);
      }
    }
    const issues = new Refuses();
    const scan = scanWith(issues);
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    expect(issues.opened).toHaveLength(0);
    expect(refuse).toBe(0);
    // The next minutes do not ask GitHub again.
    for (let n = 0; n < 3; n++) {
      clock = new Date(clock.getTime() + 60_000);
      await scan.tick();
    }
    expect(refuse).toBe(0);
    expect(issues.opened).toHaveLength(0);
    // Once the claim ends: no issue found, so it opens one.
    clock = new Date(clock.getTime() + 10 * 60_000);
    await scan.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId))).toHaveLength(1);
  });

  it('records an issue whose record failed twice when its claim is retaken, instead of opening a second (PR #25 review)', async () => {
    await onlyPage('record-lost');
    let failures = 2;
    class LosesRecord extends ScanStore {
      override async markAlertOpen(scanId: string, issueNumber: number, issueUrl: string, now: Date) {
        if (failures-- > 0) throw new Error('connection reset');
        return super.markAlertOpen(scanId, issueNumber, issueUrl, now);
      }
    }
    const lossy = new LosesRecord((store as unknown as { settingsName: string }).settingsName);
    const issues = new FakeIssues();
    const scan = new DailyScan({ store: lossy, reports: new FileStore(dir), issues, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {} });
    scan.wake = () => undefined;
    await scanOn();
    const { scanId } = await scan.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await scan.tick();
    const mine = () => issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId));
    expect(mine()).toHaveLength(1);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).not.toContain(scanId);
    // 11 minutes on: the claim is retaken, the issue found and recorded; still one issue.
    clock = new Date(clock.getTime() + 11 * 60_000);
    await scan.tick();
    expect(mine()).toHaveLength(1);
    expect((await store.openAlerts()).find((alert) => alert.scanId === scanId)).toMatchObject({ issueNumber: 101 });
  });

  it('wakes the worker before the late-scan check, and runs one check at a time while GitHub hangs (PR #25 review)', async () => {
    await onlyPage('hung-github');
    await scanOn();
    let answer: () => void = () => undefined;
    let opens = 0;
    class Hangs extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        opens += 1;
        await new Promise<void>((resolve) => (answer = resolve));
        return super.open(title, body, labels, assignees);
      }
    }
    const issues = new Hangs();
    const scan = scanWith(issues);
    let woken = 0;
    scan.wake = () => void (woken += 1);
    await scan.runNow('test');
    woken = 0;
    clock = new Date(clock.getTime() + 3 * HOUR);
    const first = scan.tick();
    // Wait until the check is inside GitHub's call.
    for (let n = 0; n < 200 && opens === 0; n++) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(opens).toBe(1);
    // The worker was woken before the check, not after GitHub answers.
    expect(woken).toBe(1);
    // A tick while the check still waits: it wakes the worker and skips its own check.
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect(woken).toBe(2);
    expect(opens).toBe(1);
    answer();
    await first;
    expect(issues.opened).toHaveLength(1);
  });

  it('lets one of two closers post the closing comment and close the alert (PR #25 review)', async () => {
    await onlyPage('two-closers');
    await scanOn();
    // A slow GitHub: each comment takes a moment, so both closers are inside the close at once.
    class Slow extends FakeIssues {
      override async comment(number: number, body: string) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return super.comment(number, body);
      }
    }
    const issues = new Slow();
    const one = scanWith(issues, `closer-a-${tag}`);
    const two = scanWith(issues, `closer-b-${tag}`);
    const { scanId } = await one.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await one.tick();
    const item = await store.claim(scanId, one.owner, clock, LEASE_MS);
    await one.record(item!, { reportId: `scan-${scanId}`, metrics: metrics(90) });
    await store.finishRunIfDone(scanId, clock);
    clock = new Date(clock.getTime() + 60_000);
    await Promise.all([one.tick(), two.tick()]);
    expect(issues.comments.filter((comment) => comment.body.startsWith(`The scan for ${scanId} finished`))).toHaveLength(1);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).not.toContain(scanId);
  });

  it('says once a day which late-scan issues stay open while the issue flow is off (PR #25 review)', async () => {
    await onlyPage('left-open');
    await scanOn();
    const on = scanWith(new FakeIssues());
    const { scanId } = await on.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await on.tick();
    // The flow off and the scan switched off too: still said, once a day (item 5 code review #3).
    await store.saveSettings({ enabled: false }, 'test', clock);
    const off = scanWith(null);
    await off.tick();
    clock = new Date(clock.getTime() + 60_000);
    await off.tick();
    const lines = logs.filter((line) => line.includes('late-scan issue(s) still open') && line.includes('close them by hand'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('the perf issue flow is off (GITHUB_ISSUES_TOKEN is not set)');
    expect((await store.openAlerts()).map((alert) => alert.scanId)).toContain(scanId);
  });

  it('records when the scan is switched on only on the switch from off to on, also on a first save (code review #5)', async () => {
    // Its own settings, never saved: the first save switching it on inserts them with enabledAt.
    const fresh = new ScanStore(`test-${randomBytes(4).toString('hex')}-switch`);
    const first = clock;
    await fresh.saveSettings({ enabled: true, timeIst: '07:00' }, 'test', first);
    expect(await fresh.settings()).toMatchObject({ enabled: true, enabledAt: first });
    // On already: another save, or sending "on" again, keeps the first time.
    clock = new Date(clock.getTime() + HOUR);
    await fresh.saveSettings({ timeIst: '08:00' }, 'test', clock);
    await fresh.saveSettings({ enabled: true }, 'test', clock);
    expect(await fresh.settings()).toMatchObject({ enabled: true, timeIst: '08:00', enabledAt: first });
    // Off, then on again: a new time.
    await fresh.saveSettings({ enabled: false }, 'test', clock);
    clock = new Date(clock.getTime() + HOUR);
    await fresh.saveSettings({ enabled: true }, 'test', clock);
    expect(await fresh.settings()).toMatchObject({ enabled: true, enabledAt: clock });
  });

  it('keeps a "did not start" alert opened after midnight open until its window ends (code review #1)', async () => {
    await onlyPage('not-started-late');
    await update<ScanPage>('PSI-API-test', SCAN_COLLECTIONS.pages, { active: true }, { active: false }, { multi: true });
    await scanOn();
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const day = istDate(clock);
    // The server was down all of day D and comes back at 02:00 IST the next morning: D's window (to 10:00) is open.
    clock = new Date(clock.getTime() + 18.5 * HOUR);
    await scan.tick();
    expect(issues.opened.filter((opened) => opened.title === `Daily scan late: ${day} did not start`)).toHaveLength(1);
    const closing = `No scan ran for ${day}. Closing; the next day's scan starts at its scan time.`;
    // A minute later it stays open: before the fix it closed here, at the first tick after midnight.
    clock = new Date(clock.getTime() + 60_000);
    await scan.tick();
    expect(issues.comments.some((comment) => comment.body === closing)).toBe(false);
    expect((await store.openAlerts()).map((alert) => alert.scanId)).toContain(day);
    // Once D's window ends (10:00 the next morning), it closes.
    clock = new Date(clock.getTime() + 8.5 * HOUR);
    await scan.tick();
    expect(issues.comments.some((comment) => comment.body === closing)).toBe(true);
  });

  it('opens no alert with the scan off, and only logs once with the issue flow off (item 4)', async () => {
    await onlyPage('stall-off');
    const issues = new FakeIssues();
    const off = scanWith(issues);
    const { scanId } = await off.runNow('test');
    clock = new Date(clock.getTime() + 3 * HOUR);
    await off.tick();
    expect(issues.opened.filter((opened) => !opened.labels.includes('scan-digest') && opened.title.includes(scanId))).toEqual([]);
    // On, but no GitHub token: one warning for the day, not one a minute.
    await scanOn();
    const quiet = scanWith(null);
    await quiet.tick();
    await quiet.tick();
    const late = logs.filter((line) => line.includes(`daily scan ${scanId}: the scan is not done 3 hours after its scan time`));
    expect(late).toHaveLength(1);
    // It names why the flow is off (here no token; a malformed GITHUB_ISSUES_REPO is named as itself).
    expect(late[0]).toContain('the perf issue flow is off (GITHUB_ISSUES_TOKEN is not set)');
  });

  it('assigns a drop issue to the owner and links the website changes from the last good day (item 1)', async () => {
    await onlyPage('owner-window');
    const issues = new FakeIssues('perf-owner');
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // A drop its second run did not confirm (noise): no issue, and the day still counts as good.
    const noisy = await scanDay(scan, 1, 70, 90);
    expect(issues.opened).toHaveLength(0);
    // The next day's drop is confirmed: the window starts at the noisy day, the last good one.
    const dropDay = await scanDay(scan, 1, 70);
    expect(issues.opened).toHaveLength(1);
    const [opened] = issues.opened;
    expect(opened!.assignees).toEqual(['perf-owner']);
    expect(opened!.labels).toEqual(['perf-drop']);
    expect(opened!.body).toContain(`between ${noisy}, the last good day, and ${dropDay}, the drop day`);
    expect(opened!.body).toContain(`https://github.com/guvi-geek/qwik-guvi/commits/main/?since=${noisy}&until=${nextDay(dropDay)}`);
    // Dates and a link only: nothing from the website's commits is in the issue.
    expect(opened!.body).not.toMatch(/author|committed|Merge pull request/i);
  });

  it('starts the window at the last day the 10 point rule judged good, not at a paused day (review #4)', async () => {
    await onlyPage('window-paused');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // Three days build the baseline (no day before them was judged), then one day judged good on 13.6.0.
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    const judgedGood = await scanDay(scan, 1, 90);
    // PSI moves to 13.7.0 and the page sits 20 points down, still PASS: the 10 point rule is paused, no drop.
    for (let n = 0; n < 3; n++) await scanDay(scan, 1, 70, 70, 'PASS', '13.7.0');
    expect(issues.opened).toHaveLength(0);
    // With 3 days on 13.7.0 the rule is on again: 55 is a drop, confirmed.
    const dropDay = await scanDay(scan, 1, 55, 55, 'PASS', '13.7.0');
    expect(issues.opened).toHaveLength(1);
    // The paused days were not judged by score, so the window reaches back to the 13.6.0 day.
    expect(issues.opened[0]!.body).toContain(`between ${judgedGood}, the last good day, and ${dropDay}, the drop day`);
  });

  it('opens a drop issue unassigned when no owner is set, as before (item 1)', async () => {
    await onlyPage('no-owner');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    await scanDay(scan, 1, 70);
    expect(issues.opened).toHaveLength(1);
    expect(issues.opened[0]).not.toHaveProperty('assignees');
    expect(issues.opened[0]!.body).toContain('**What changed:**');
  });

  it('pauses only the 10 point rule after a Lighthouse update, and names the version in the issue (item 6)', async () => {
    const url = await onlyPage('lh-version');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // PSI moves to 13.7.0 and the score falls 20 points, still PASS: no drop, no second run.
    const quiet = await scanDay(scan, 1, 70, 70, 'PASS', '13.7.0');
    const [quietItem] = (await store.items(quiet)).filter((item) => item.kind === 'scan');
    expect(quietItem).toMatchObject({ lighthouseVersion: '13.7.0', drop: false, baseline: { scoreRule: false, lighthouseVersion: '13.7.0' } });
    expect(issues.opened).toHaveLength(0);
    // PASS to FAIL on the new version is still a drop.
    await scanDay(scan, 1, 69, 69, 'FAIL', '13.7.0');
    expect(issues.opened).toHaveLength(1);
    expect(issues.opened[0]!.body).toContain('Measured on Lighthouse 13.7.0.');
    expect(issues.opened[0]!.body).toContain('the 10 point rule does not compare against it');
    expect(issues.opened[0]!.title).toBe(`Speed drop: /scan-test-${tag}-lh-version (mobile), PASS to FAIL on Lighthouse 13.7.0`);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'verdict', baseline: { lighthouseVersion: '13.7.0', scoreRule: false } });
  });

  it('keeps a score-drop issue open across a Lighthouse update while the page still passes (review #1)', async () => {
    const url = await onlyPage('lh-score');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // 75 PASS on 13.6.0: a score drop, confirmed.
    await scanDay(scan, 1, 75);
    expect(issues.opened).toHaveLength(1);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'score' });
    // One good day on 13.6.0 (88 is within 5 of 90): the run starts.
    await scanDay(scan, 1, 88);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 1 });
    // PSI moves to 13.7.0 and the page stays at 75 PASS: before the fix, 2 PASS days closed it.
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    // A day that cannot be judged writes nothing to the count (review 4 #5): neither good nor bad.
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 1 });
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    // A patch release is the same version: no second comment (review 3 #3).
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.1');
    expect(issues.closed).toEqual([]);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ state: 'open', versionNoted: '13.7.0' });
    // One "does not close by itself" comment, not one a day or one a patch, worded as "while" (review 4 #5).
    expect(issues.comments).toHaveLength(1);
    expect(issues.comments[0]!.body).toContain('while PSI measures this page on another version than the baseline');
    expect(issues.comments[0]!.body).toContain('this issue does not close by itself');
  });

  it('lets one canary day on another version cost one day, not the run, and still close the issue (review 4 #5)', async () => {
    const url = await onlyPage('lh-canary');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    await scanDay(scan, 1, 75);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'score' });
    // A good day on 13.6.0, then one day PSI served on 13.7.0 (a rollout canary), then back on 13.6.0.
    await scanDay(scan, 1, 88);
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 1 });
    // Back on 13.6.0: the canary day was not a good day, so "in a row" starts again at 1, then reaches 2 and closes.
    await scanDay(scan, 1, 88);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 1 });
    await scanDay(scan, 1, 88);
    expect(issues.closed).toEqual([101]);
    // The canary's comment said "while", so the close that follows does not contradict it.
    expect(issues.comments).toHaveLength(2);
    expect(issues.comments[0]!.body).toContain('PSI measured this page on Lighthouse 13.7.0');
    expect(issues.comments[0]!.body).toContain("Days back on the baseline's version are judged as before");
    expect(issues.comments[1]!.body).toContain('Back at the baseline for 2 days in a row');
  });

  it('comments once when a Lighthouse update leaves a FAIL-baseline issue unable to close by itself (item 6)', async () => {
    const url = await onlyPage('lh-fail');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [60, 61, 59]) await scanDay(scan, 1, score, score, 'FAIL');
    await scanDay(scan, 1, 45, 45, 'FAIL');
    expect(issues.opened).toHaveLength(1);
    // Two FAIL days on 13.7.0 at the old baseline score: neither counts, one comment.
    await scanDay(scan, 1, 60, 60, 'FAIL', '13.7.0');
    await scanDay(scan, 1, 60, 60, 'FAIL', '13.7.0');
    expect(issues.comments).toHaveLength(1);
    expect(issues.comments[0]!.body).toContain('this issue does not close by itself');
    expect(issues.closed).toEqual([]);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 0, versionNoted: '13.7.0' });
  });

  it('fills the Lighthouse version of days saved before versions were stored, from their reports (item 6)', async () => {
    await onlyPage('lh-fill');
    const scan = scanWith(null);
    const scanId = await scanDay(scan, 1, 90, 90, 'PASS', 'omit');
    const [item] = (await store.items(scanId)).filter((entry) => entry.kind === 'scan');
    expect(item).not.toHaveProperty('lighthouseVersion');
    const filler = new DailyScan({
      store,
      // Only loadReport is read; this day's report says 13.6.0, any other is not found.
      reports: { loadReport: async (id: string) => (id === item!.reportId ? { lighthouseVersion: '13.6.0' } : null) } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log,
      now: () => clock,
    });
    expect(await filler.fillVersions()).toBeGreaterThan(0);
    expect((await store.items(scanId)).find((entry) => entry.kind === 'scan')).toMatchObject({ lighthouseVersion: '13.6.0' });
    // Filled once: a second pass finds nothing of this day to change.
    await filler.fillVersions();
    expect((await store.items(scanId)).find((entry) => entry.kind === 'scan')).toMatchObject({ lighthouseVersion: '13.6.0' });
  });

  it('measures an item with one runReport, saves its report, and finishes the scan', async () => {
    const url = await onlyPage('measure');
    const scan = scanWith(null, `measure-${tag}`);
    const { scanId } = await scan.runNow('test');
    await scan.drain();
    const [item] = await store.items(scanId);
    expect(item).toMatchObject({ url, status: 'done', tries: 1, drop: false, baseline: null });
    expect(item!.score).toBeGreaterThan(0);
    expect(['PASS', 'FAIL']).toContain(item!.verdict);
    const report = await new FileStore(dir).loadReport(item!.reportId!);
    expect(report).not.toBeNull();
    // The real path for the version (item 6): a real PSI response (Lighthouse 13.6.0) through runReport carries
    // the median run's version in the saved report, and the scan files the day under it.
    expect(report!.environment.lighthouseVersion).toBe('13.6.0');
    // Item 5: the scan's report is tagged at save, so the report list (no search) leaves it out by default.
    // A search by its id would find it on purpose (review #9), so the plain list is what is checked.
    expect(report!.source).toBe('scan');
    const listed = (await new FileStore(dir).listSummaries()).map((summary) => summary.reportId);
    expect(listed).not.toContain(item!.reportId);
    expect((await new FileStore(dir).listSummaries({ scans: true })).map((summary) => summary.reportId)).toContain(item!.reportId);
    expect(item!.lighthouseVersion).toBe('13.6.0');
    expect(await store.run(scanId)).toMatchObject({ status: 'done', done: 1, failed: 0 });
  });

  it('fails an item whose page returned 404, so an error page never enters the baseline', async () => {
    const notFound = (async () => {
      const raw = JSON.parse(JSON.stringify(ALL));
      raw.lighthouseResult.fetchTime = new Date(Date.UTC(2026, 1, 1) + calls++ * 1000).toISOString();
      raw.lighthouseResult.audits['network-requests'] = {
        details: { type: 'table', items: [{ url: raw.lighthouseResult.finalUrl, resourceType: 'Document', statusCode: 404, transferSize: 1000 }] },
      };
      return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const scan = new DailyScan({ store, reports: new FileStore(dir), issues: null, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl: notFound, sleepImpl: async () => {} });
    await expect(scan.measure({ url: 'https://www.guvi.in/zen-class/', strategy: 'mobile' })).rejects.toThrow(/Stopped after the first run: the page returned 404/);

    // In a scan, a 404 page fails at once: no second try, so no second error-page report (fifth review #2).
    await onlyPage('not-found');
    await store.saveSettings({ strategies: ['mobile'] }, 'test', clock);
    scan.wake = () => undefined;
    const { scanId } = await scan.runNow('test');
    await scan.drain();
    expect(await store.items(scanId)).toMatchObject([{ status: 'failed', tries: 1 }]);
  });

  it('confirms a drop with a second run, opens one issue, stays quiet on a later bad day, and closes after 2 good days', async () => {
    const url = await onlyPage('flow');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // Days 1 to 3 build the baseline (90). No drop is checked before 3 days.
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 91);
    await scanDay(scan, 1, 89);
    // Day 4: 70 is 20 under the baseline; the second run (72) confirms it.
    const dropDay = await scanDay(scan, 1, 70, 72);
    expect(issues.opened).toHaveLength(1);
    expect(issues.opened[0]!.title).toBe(`Speed drop: /scan-test-${tag}-flow (mobile), score 90 to 70`);
    expect(issues.opened[0]!.labels).toEqual(['perf-drop']);
    expect(issues.opened[0]!.body).toContain(`https://ui.test/#/report/scan-${dropDay}`);
    expect(issues.opened[0]!.body).toContain(`https://ui.test/#/report/confirm-${dropDay}`);
    const [dropItem] = (await store.items(dropDay)).filter((item) => item.kind === 'scan');
    expect(dropItem).toMatchObject({ drop: true, confirmed: true, delta: -20 });
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ issueNumber: 101, state: 'open', goodDays: 0 });

    // Day 5: still bad. No second issue, no comment.
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(1);
    expect(issues.comments).toHaveLength(0);

    // 84 is not a drop (6 under) but not back at the baseline either: no good day.
    await scanDay(scan, 1, 84);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(0);

    // Days 7 and 8: back within 5 points of the frozen baseline (90). The second good day closes it.
    await scanDay(scan, 1, 85);
    expect(issues.closed).toEqual([]);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(1);
    await scanDay(scan, 1, 88);
    expect(issues.comments.map((comment) => comment.number)).toEqual([101]);
    expect(issues.comments[0]!.body).toContain('Back at the baseline for 2 days in a row');
    expect(issues.closed).toEqual([101]);
    expect(await store.openIssue(url, 'mobile')).toBeNull();
  });

  it('shows one past scan day by date, with the issue open that day, and steps to the days around it', async () => {
    const url = await onlyPage('by-date');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    const first = await scanDay(scan, 0, 90);
    const second = await scanDay(scan, 1, 91);
    const third = await scanDay(scan, 1, 89);
    const dropDay = await scanDay(scan, 1, 70, 72);
    await scanDay(scan, 1, 86);
    // The second good day closes the issue, at 01:30 IST: before 05:30 IST, so the close falls on the UTC day
    // before, and a day start taken in UTC would drop the issue from its own day (code review 1, #7).
    clock = new Date(clock.getTime() + DAY - 6 * 60 * 60 * 1000);
    const closeDay = await scanDay(scan, 0, 88);
    expect(issues.closed).toEqual([101]);
    const after = await scanDay(scan, 1, 90);
    // A page turned on after these days: no past day lists it (code review 1, #7).
    await store.addPage(`${url}-later`, 'A', 'test', clock);
    // The page moves to group B after these days: they keep it in A, the group they measured it in (code review 5, #2).
    const page = (await store.pages()).find((entry) => entry.url === url)!;
    await store.updatePage(String(page._id), { group: 'B' }, 'test', clock);
    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const day = async (date: string) => {
      const response = await app.inject({ method: 'GET', url: `/scan/day/${date}` });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    // While the issue still has its real close, 01:30 IST on the close day (20:00 UTC the day before): the
    // close day lists it, which a day start taken in UTC would not (code review 1, #7; kept by the
    // regression check of code review 6).
    // The day's own scan closed it: shown as closed, not as open (code review 8, #3).
    expect((await day(closeDay)).results[0].mobile.issue).toMatchObject({ issueNumber: 101, closed: true });
    // Then its close moved to 01:00 IST on the last day, after its midnight but before its scan started at
    // 01:30, as the day before's scan running late would close it: the last day's view leaves it out,
    // since its own scan never saw it open (code review 6, #2). The close day still shows it (below).
    const lastStart = new Date((await store.run(after))!.startedAt);
    await update('PSI-API-test', SCAN_COLLECTIONS.issues, { url, strategy: 'mobile', issueNumber: 101 }, { closedAt: new Date(lastStart.getTime() - 30 * 60 * 1000) });

    // A day before the issue: its own scores and report, no issue, and the next scan day.
    const one = await day(first);
    expect(one).toMatchObject({ date: first, today: after, run: { scanId: first, status: 'done', total: 1, done: 1, failed: 0 } });
    expect(one.days.next).toBe(second);
    expect(one.results).toEqual([expect.objectContaining({ url, group: 'A', desktop: null })]);
    expect(one.results[0].mobile).toMatchObject({ status: 'done', score: 90, reportId: `scan-${first}`, issue: null });

    // The drop day: confirmed by its second run, with the issue that day opened.
    const drop = await day(dropDay);
    expect(drop.days).toMatchObject({ previous: third });
    expect(drop.results[0].mobile).toMatchObject({ score: 70, drop: true, confirmStatus: 'done', issue: { issueNumber: 101 } });
    expect(drop.results[0].mobile.issue.closed).toBeUndefined();
    // With its close moved past the close day's scan, the close day shows it open (it was, when that day's
    // results were final), and the day after leaves it out.
    const closeDayIssue = (await day(closeDay)).results[0].mobile.issue;
    expect(closeDayIssue).toMatchObject({ issueNumber: 101 });
    expect(closeDayIssue.closed).toBeUndefined();
    expect((await day(after)).results[0].mobile.issue).toBeNull();

    // A day with no scan: no run, no rows, and the scan days around it.
    const before = new Date(Date.parse(`${first}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
    expect(await day(before)).toMatchObject({ run: null, results: [], days: { next: first } });
    // A run with no items two days before (no page was on): no scan, so the days around it skip it (code review 8, #4).
    const emptyDay = new Date(Date.parse(`${first}T00:00:00Z`) - 2 * DAY).toISOString().slice(0, 10);
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId: emptyDay }, { status: 'done', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: clock, total: 0, done: 0, failed: 0 });
    expect((await day(before)).days.previous).not.toBe(emptyDay);
    expect((await day(first)).days.previous).not.toBe(emptyDay);
    expect(await day(nextDay(after))).toMatchObject({ run: null, results: [], days: { previous: after, next: null } });

    // Not a real day.
    for (const bad of ['2026-02-30', '2026-1-01', 'today']) {
      const response = await app.inject({ method: 'GET', url: `/scan/day/${bad}` });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('BAD_DATE');
    }

    // The live view names the scan day before the one it shows, also on a day whose scan has not run
    // yet: it then shows the last scan, and its day picker names that day (code review #2).
    expect((await app.inject({ method: 'GET', url: '/scan' })).json().days).toMatchObject({ previous: closeDay });
    clock = new Date(clock.getTime() + DAY);
    expect((await app.inject({ method: 'GET', url: '/scan' })).json()).toMatchObject({ today: nextDay(after), lastRun: { scanId: after }, days: { previous: closeDay } });
    await app.close();
  });

  it("counts a past day's done and failed from its items while it runs, not the run's stored totals (code review 2, #1)", async () => {
    const urls = [await onlyPage('day-counts')];
    // Three pages: one measured, one cut off mid-measurement, one never claimed (still queued).
    for (const n of [2, 3]) {
      urls.push(`https://www.guvi.in/scan-test-${tag}-day-counts-${n}`);
      await store.addPage(urls[urls.length - 1]!, 'A', 'test', clock);
    }
    const scan = scanWith(null, `day-counts-${tag}`);
    const { scanId } = await scan.runNow('test');
    // One of the two items measured; the other still queued, so the run is still running.
    const item = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
    await scan.record(item, { reportId: `counts-${scanId}`, metrics: metrics(90) });
    // The other mid-measurement, as a crash would leave it.
    const cut = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
    const waiting = urls.find((url) => url !== item.url && url !== cut.url)!;
    expect(await store.run(scanId)).toMatchObject({ status: 'running', done: 0 });
    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const day = (await app.inject({ method: 'GET', url: `/scan/day/${scanId}` })).json();
    expect(day.run).toMatchObject({ status: 'running', total: 3, done: 1, failed: 0 });
    const cellOf = (answer: { results: Array<{ url: string; mobile: { status: string } }> }, url: string) => answer.results.find((row) => row.url === url)!.mobile.status;
    expect(cellOf(day, cut.url)).toBe('running');
    expect(cellOf(day, waiting)).toBe('queued');
    // The next day's scan stops this one: the item it left mid-measurement shows as skipped, not running
    // for good (code review 5, #3). Stored as it was.
    await update('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'stopped', finishedAt: clock });
    const stopped = (await app.inject({ method: 'GET', url: `/scan/day/${scanId}` })).json();
    expect(stopped.run).toMatchObject({ status: 'stopped', done: 1 });
    expect(cellOf(stopped, cut.url)).toBe('skipped');
    expect(cellOf(stopped, item.url)).toBe('done');
    // Queued under a stopped run, no worker will serve it: skipped too (code review 6, #5).
    expect(cellOf(stopped, waiting)).toBe('skipped');
    expect((await store.items(scanId)).find((entry) => entry.url === cut.url)!.status).toBe('running');
    await app.close();
  });

  it('counts good days only when they follow each other (code review #5)', async () => {
    const url = await onlyPage('in-a-row');
    const issues = new FakeIssues();
    const scan = scanWith(issues, `in-a-row-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(1);
    // A good day, then two days with no result (not scanned), then another good day: not "2 in a row".
    await scanDay(scan, 1, 89);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(1);
    await scanDay(scan, 3, 89);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(1);
    expect(issues.closed).toEqual([]);
    // The next day follows it: now it closes.
    await scanDay(scan, 1, 89);
    expect(issues.closed).toEqual([101]);
  });

  it('tries a failed close again on the next good day, even after a day without a result (second review)', async () => {
    const url = await onlyPage('close-retry');
    let closeFailures = 1;
    class FlakyIssues extends FakeIssues {
      override async close(number: number) {
        if (closeFailures > 0) {
          closeFailures -= 1;
          throw new Error('GitHub 502');
        }
        return super.close(number);
      }
    }
    const issues = new FlakyIssues();
    const scan = scanWith(issues, `close-retry-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 60);
    // Two good days in a row: the comment is posted, the close fails.
    await scanDay(scan, 1, 89);
    await scanDay(scan, 1, 89);
    expect(issues.comments).toHaveLength(1);
    expect(issues.closed).toEqual([]);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(2);
    // A day with no result, then a good day: the close is tried again, with no second comment.
    await scanDay(scan, 2, 89);
    expect(issues.closed).toEqual([101]);
    expect(issues.comments).toHaveLength(1);
    expect(await store.openIssue(url, 'mobile')).toBeNull();
  });

  it('does not close an issue of unknown baseline version because a new version scores higher (verify A)', async () => {
    const url = await onlyPage('lh-unknown');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // PSI named no version on these days: the issue's baseline is frozen with none.
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score, score, 'PASS', null);
    await scanDay(scan, 1, 70, 70, 'PASS', null);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'score', baseline: { lighthouseVersion: null } });
    // Days on 13.7.0 score 88, within 5 of the old 90 only because the version changed: not a recovery.
    await scanDay(scan, 1, 88, 88, 'PASS', '13.7.0');
    await scanDay(scan, 1, 88, 88, 'PASS', '13.7.0');
    const last = await scanDay(scan, 1, 88, 88, 'PASS', '13.7.0');
    expect(issues.closed).toEqual([]);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 0, versionNoted: '13.7.0' });
    expect(issues.comments).toHaveLength(1);
    expect(issues.comments[0]!.body).toContain("the Lighthouse version of this issue's baseline is not known");
    // The stored day says why the score was not compared.
    const [day] = (await store.items(last)).filter((entry) => entry.kind === 'scan');
    expect(day!.baseline).toMatchObject({ lighthouseVersion: 'unknown' });
  });

  /** A score issue opened on 13.6.0 days: baseline 90, drop day 75. */
  async function scoreIssue(name: string, issues: IssueClient) {
    const url = await onlyPage(name);
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    const openDay = await scanDay(scan, 1, 75);
    const issue = (await store.openIssue(url, 'mobile'))!;
    expect(issue).toMatchObject({ openedBy: 'score', openScanId: openDay, baseline: { lighthouseVersion: '13.6.0' } });
    return { url, scan, issue, openDay };
  }

  it("fills an issue baseline whose report gives no version from the day it opened on (review 5 #2)", async () => {
    const { url, issue } = await scoreIssue('lh-fallback', new FakeIssues());
    // As saved before versions were stored: no version field on its baseline at all.
    const { lighthouseVersion: _dropped, ...legacy } = issue.baseline;
    await store.updateIssue(issue, { baseline: legacy as typeof issue.baseline });
    const filler = new DailyScan({
      store,
      // Every report is gone: the version can only come from the day the issue opened on.
      reports: { loadReport: async () => null } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log,
      now: () => clock,
    });
    await filler.fillVersions();
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ baseline: { lighthouseVersion: '13.6.0' } });
  });

  it('never writes a version on a baseline the new code saved as unknown: it mixes every version (self-review S3)', async () => {
    const url = await onlyPage('lh-unknown-final');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    // Baseline days on 13.6.0, then the drop on a day PSI named no version for: the baseline is built from
    // days of every version and saved with lighthouseVersion null.
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    await scanDay(scan, 1, 70, 70, 'PASS', null);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ baseline: { lighthouseVersion: null } });
    // A fill pass, with every report naming 13.6.0 (as the newest baseline day's would): the baseline stays unknown.
    const filler = new DailyScan({
      store,
      reports: { loadReport: async () => ({ lighthouseVersion: '13.6.0' }) } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log,
      now: () => clock,
    });
    await filler.fillVersions();
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ baseline: { lighthouseVersion: null } });
  });

  it('does not judge an issue the fill has not reached yet, so it posts no wrong comment (review 5 #1)', async () => {
    const issues = new FakeIssues();
    const { url, scan, issue } = await scoreIssue('lh-unfilled', issues);
    // As saved before versions were stored, and not filled yet: no version field on the baseline at all.
    const { lighthouseVersion: _dropped, ...unfilled } = issue.baseline;
    await store.updateIssue(issue, { baseline: unfilled as typeof issue.baseline });
    await scanDay(scan, 1, 88, 88, 'PASS', '13.7.0');
    await scanDay(scan, 1, 88, 88, 'PASS', '13.7.0');
    expect(issues.comments).toEqual([]);
    expect(issues.closed).toEqual([]);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ goodDays: 0 });
    expect(await store.openIssue(url, 'mobile')).not.toHaveProperty('versionNoted');
    expect(logs.some((line) => line.includes(`issue #${issue.issueNumber} is not judged today`))).toBe(true);
  });

  it('records a posted version comment apart from it, tried twice, so a failed write does not repeat it (review 5 #7)', async () => {
    const issues = new FakeIssues();
    const { url, scan } = await scoreIssue('lh-note-retry', issues);
    const original = store.updateIssue.bind(store);
    let failures = 1;
    store.updateIssue = async (target, fields) => {
      if ('versionNoted' in fields && failures-- > 0) throw new Error('connection dropped');
      return original(target, fields);
    };
    try {
      await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
      await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    } finally {
      store.updateIssue = original;
    }
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ versionNoted: '13.7.0' });
    expect(issues.comments).toHaveLength(1);
  });

  it('retries a close on a day that was not judged with a recovery comment that has no cross-version table (review 5 #3)', async () => {
    let commentFailures = 1;
    class FlakyIssues extends FakeIssues {
      override async comment(number: number, body: string) {
        if (body.startsWith('Back at') && commentFailures-- > 0) throw new Error('GitHub 502');
        return super.comment(number, body);
      }
    }
    const issues = new FlakyIssues();
    const { url, scan } = await scoreIssue('lh-close-notable', issues);
    // Two good days on 13.6.0: the recovery comment fails, so the close is not tried.
    await scanDay(scan, 1, 89);
    const lastGood = await scanDay(scan, 1, 89);
    const reached = (await store.openIssue(url, 'mobile'))!;
    expect(reached.goodDays).toBe(2);
    // Never written: the comment failed before it could be.
    expect(reached.recoveryCommented).not.toBe(true);
    // A day on 13.7.0 retries the close, naming the last good day, with no table of 13.7.0 numbers.
    await scanDay(scan, 1, 55, 55, 'PASS', '13.7.0');
    expect(issues.closed).toEqual([101]);
    expect(issues.comments).toEqual([{ number: 101, body: `Back at the baseline for 2 days in a row (latest: ${lastGood}). Closing.` }]);
  });

  it('closes a verdict issue that passes again on a new version without a cross-version score table (verify 5 #5)', async () => {
    const url = await onlyPage('lh-verdict-close');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // 85 FAIL on both runs: PASS to FAIL, and not 10 points down, so a verdict drop.
    await scanDay(scan, 1, 85, 85, 'FAIL');
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'verdict' });
    // PSI moves to 13.7.0 and the page passes again at 60 for 2 days: judged by the verdict, it closes.
    await scanDay(scan, 1, 60, 60, 'PASS', '13.7.0');
    const latest = await scanDay(scan, 1, 60, 60, 'PASS', '13.7.0');
    expect(issues.closed).toEqual([101]);
    expect(issues.comments).toHaveLength(1);
    expect(issues.comments[0]!.body).toContain(`PASS again for 2 days in a row on Lighthouse 13.7.0 (latest: ${latest}). Closing.`);
    expect(issues.comments[0]!.body).not.toContain('| Score |');
    expect(issues.comments[0]!.body).not.toContain('Back at the baseline');
  });

  it('tries a failed close again on a day that cannot be judged, instead of wiping the reached recovery (verify C)', async () => {
    const url = await onlyPage('close-retry-version');
    let closeFailures = 1;
    class FlakyIssues extends FakeIssues {
      override async close(number: number) {
        if (closeFailures > 0) {
          closeFailures -= 1;
          throw new Error('GitHub 502');
        }
        return super.close(number);
      }
    }
    const issues = new FlakyIssues();
    const scan = scanWith(issues, `close-retry-version-${tag}`);
    for (const score of [90, 91, 89]) await scanDay(scan, 1, score);
    // A score drop (75, still PASS) on 13.6.0.
    await scanDay(scan, 1, 75);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ openedBy: 'score' });
    // Two good days in a row on 13.6.0: the recovery comment is posted, the close fails.
    await scanDay(scan, 1, 89);
    await scanDay(scan, 1, 89);
    expect(issues.closed).toEqual([]);
    expect((await store.openIssue(url, 'mobile'))!.goodDays).toBe(2);
    // PSI moves to 13.7.0: no later day of this score issue can be judged. The close is tried again, not wiped.
    await scanDay(scan, 1, 75, 75, 'PASS', '13.7.0');
    expect(issues.closed).toEqual([101]);
    expect(await store.openIssue(url, 'mobile')).toBeNull();
    // One "Back at the baseline" comment, and no contradicting "does not close by itself" one.
    expect(issues.comments).toHaveLength(1);
    expect(issues.comments[0]!.body).toContain('Back at the baseline');
  });

  it('still queues the second run once when queuing it loses the connection the first time (third review #1)', async () => {
    await onlyPage('confirm-retry');
    let failures = 1;
    class DropsOnce extends ScanStore {
      override async addItem(item: Parameters<ScanStore['addItem']>[0]) {
        if (failures > 0) {
          failures -= 1;
          throw new Error('connection reset');
        }
        return super.addItem(item);
      }
    }
    const own = new DropsOnce(`test-${tag}-confirm-retry`);
    await own.saveSettings({ strategies: ['mobile'] }, 'test', clock);
    const scan = new DailyScan({ store: own, reports: new FileStore(dir), issues: null, publicUrl: 'https://ui.test', log, now: () => clock, fetchImpl, sleepImpl: async () => {} });
    scan.wake = () => undefined;
    for (const [offset, score] of [[0, 90], [1, 90], [1, 90], [1, 60]] as const) {
      clock = new Date(clock.getTime() + offset * DAY);
      const { scanId } = await scan.runNow('test');
      const item = (await own.claim(scanId, scan.owner, clock, LEASE_MS))!;
      await scan.record(item, { reportId: `scan-${scanId}`, metrics: metrics(score) });
      if (score === 60) expect((await own.items(scanId)).filter((entry) => entry.kind === 'confirm')).toHaveLength(1);
    }
  });

  it('records a second run for a stopped scan as skipped, not queued where no worker reads (third review #3)', async () => {
    const url = await onlyPage('stopped-confirm');
    const scanId = istDate(clock);
    await atomicUpsert('PSI-API-test', SCAN_COLLECTIONS.runs, { scanId }, { status: 'stopped', trigger: 'schedule', startedBy: 'scheduler', startedAt: clock, finishedAt: clock, total: 1, done: 0, failed: 0 });
    await store.addItem({
      scanId, url, group: 'A', strategy: 'mobile', kind: 'confirm', order: 100_000, status: 'queued',
      tries: 0, leaseOwner: null, leaseUntil: null, reportId: null, error: null, createdAt: clock, startedAt: null, finishedAt: null,
      baseline: null, delta: null, drop: false,
    });
    expect(await store.items(scanId)).toMatchObject([{ kind: 'confirm', status: 'skipped' }]);
    expect(await store.run(scanId)).toMatchObject({ status: 'stopped' });
  });

  it('records a speed-drop issue GitHub made although its reply was lost, instead of opening a second (item 5 code review #1)', async () => {
    const url = await onlyPage('drop-lost-reply');
    let lose = 1;
    class LostReply extends FakeIssues {
      override async open(title: string, body: string, labels: string[], assignees?: string[]) {
        const opened = await super.open(title, body, labels, assignees);
        if (lose-- > 0) throw new Error('GitHub POST /issues: no answer in 30 s');
        return opened;
      }
    }
    const issues = new LostReply();
    // Numbers no other test's record in the shared database holds.
    issues.base = randomInt(1_000_000, 2_000_000);
    const scan = scanWith(issues, `drop-lost-reply-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 60);
    // Made on GitHub, but not recorded.
    expect(issues.opened).toHaveLength(1);
    expect(await store.openIssue(url, 'mobile')).toBeNull();
    // The next bad day finds that issue and records it: still one issue.
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(1);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ issueNumber: issues.base + 1 });
  });

  it('does not take another host\'s open issue for the same path as this page\'s (item 4 code review, 15 Dec #1)', async () => {
    const url = await onlyPage('drop-other-host');
    const other = new URL(url);
    other.host = 'other-host.test';
    const issues = new FakeIssues();
    issues.base = randomInt(1_000_000, 2_000_000);
    // The other host's page has an open drop issue whose title shows the same path.
    const theirs = await issues.open(`Speed drop: ${new URL(url).pathname}${new URL(url).search} (mobile), 90 → 60`, 'body', ['perf-drop']);
    await store.addIssue({ url: other.href, strategy: 'mobile', issueNumber: theirs.number, issueUrl: theirs.url, state: 'open', openedAt: clock, closedAt: null, openScanId: istDate(clock), baseline: { score: 90, lcp: null, tbt: null, cls: null, fcp: null, speedIndex: null, verdict: 'PASS', reportId: null, days: 3 }, goodDays: 0, lastGoodScanId: null });
    const scan = scanWith(issues, `drop-other-host-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 60);
    // This page gets its own issue; the other page keeps its own.
    expect(issues.opened).toHaveLength(2);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ issueNumber: theirs.number + 1 });
    expect(await store.openIssue(other.href, 'mobile')).toMatchObject({ issueNumber: theirs.number });
  });

  it('lets go of an issue closed by hand on GitHub, so a later drop opens a new one (fourth review #1)', async () => {
    const url = await onlyPage('closed-by-hand');
    const closedOnGitHub = new Set<number>();
    class WithState extends FakeIssues {
      async state(number: number) {
        return closedOnGitHub.has(number) ? ('closed' as const) : ('open' as const);
      }
    }
    const issues = new WithState();
    const scan = scanWith(issues, `closed-by-hand-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(1);
    // Still open on GitHub: a bad day keeps the page under that issue, no new one.
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(1);
    // Someone closes #101 by hand. The next bad day closes the record and opens a new issue.
    closedOnGitHub.add(101);
    await scanDay(scan, 1, 60);
    expect(issues.opened).toHaveLength(2);
    expect(await store.openIssue(url, 'mobile')).toMatchObject({ issueNumber: 102 });
  });

  it('opens no issue when the second run does not show the drop', async () => {
    await onlyPage('noise');
    const issues = new FakeIssues();
    const scan = scanWith(issues);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    const day = await scanDay(scan, 1, 60, 88);
    expect(issues.opened).toEqual([]);
    const items = await store.items(day);
    expect(items.map((item) => item.kind)).toEqual(['scan', 'confirm']);
    expect(items[0]).toMatchObject({ drop: true, confirmed: false });
  });

  it('reports a second run that failed both tries, so the view does not say it is still pending (#21 review)', async () => {
    const url = await onlyPage('confirm-failed');
    const issues = new FakeIssues();
    const scan = scanWith(issues, `confirm-failed-${tag}`);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    clock = new Date(clock.getTime() + DAY);
    const { scanId } = await scan.runNow('test');
    // The day's run drops 30 points; its second run fails both tries (a PSI error).
    const daily = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
    await scan.record(daily, { reportId: `scan-${scanId}`, metrics: metrics(60) });
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const confirm = (await store.claim(scanId, scan.owner, clock, LEASE_MS))!;
      expect(confirm.kind).toBe('confirm');
      await store.failItem(confirm, scan.owner, 'PSI timed out', MAX_TRIES, clock);
    }
    await store.finishRunIfDone(scanId, clock);
    expect(issues.opened).toEqual([]);

    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const row = (await app.inject({ method: 'GET', url: '/scan' })).json().results.find((entry: { url: string }) => entry.url === url);
    await app.close();
    expect(row.mobile).toMatchObject({ status: 'done', drop: true, confirmed: null, confirmStatus: 'failed' });
  });

  it('keeps the drop in the results but opens nothing when the flow is off (no token)', async () => {
    const url = await onlyPage('off');
    const scan = scanWith(null);
    await scanDay(scan, 0, 90);
    await scanDay(scan, 1, 90);
    await scanDay(scan, 1, 90);
    const day = await scanDay(scan, 1, 90, 90, 'FAIL');
    expect((await store.items(day))[0]).toMatchObject({ drop: true, confirmed: true });
    expect(await store.openIssue(url, 'mobile')).toBeNull();
    expect(logs.some((line) => line.includes('the perf issue flow is off'))).toBe(true);
  });

  it('serves the routes: results, settings, run now once, and pages', async () => {
    const url = await onlyPage('routes');
    const scan = scanWith(null, `routes-${tag}`);
    scan.wake = () => undefined;
    const app = buildServer({ store: new FileStore(dir), scan });
    await app.ready();
    const json = { 'content-type': 'application/json', 'cf-access-authenticated-user-email': 'seo@guvi.in' };

    const settings = await app.inject({ method: 'PUT', url: '/scan/settings', headers: json, payload: { timeIst: '06:30', strategies: ['mobile'] } });
    expect(settings.json()).toMatchObject({ timeIst: '06:30', strategies: ['mobile'], updatedBy: 'seo@guvi.in' });
    expect((await app.inject({ method: 'PUT', url: '/scan/settings', headers: json, payload: { timeIst: '25:00' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/scan/settings', headers: json, payload: { strategies: [] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/scan/settings', headers: json, payload: { strategies: ['mobile', 'mobile'] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/scan/settings', headers: json, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/scan/settings', payload: 'enabled=true', headers: { 'content-type': 'text/plain' } })).statusCode).toBe(415);

    // Run now: once a day.
    expect((await app.inject({ method: 'POST', url: '/scan/run', headers: json, payload: {} })).statusCode).toBe(202);
    const again = await app.inject({ method: 'POST', url: '/scan/run', headers: json, payload: {} });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('SCAN_EXISTS');

    const state = (await app.inject({ method: 'GET', url: '/scan' })).json();
    // Other runs' pages may sit in the test database's last scan; this page is in the results.
    expect(state.lastRun).toMatchObject({ trigger: 'manual', startedBy: 'seo@guvi.in', status: 'running' });
    expect(state.results.find((row: { url: string }) => row.url === url)).toMatchObject({ group: 'A', mobile: { status: 'queued' } });
    expect(state.issues).toEqual({ on: false, repo: null, offReason: 'GITHUB_ISSUES_TOKEN is not set' });

    // Pages: add, refuse a duplicate and an address PSI cannot measure, change the group, turn off.
    const added = await app.inject({ method: 'POST', url: '/scan/pages', headers: json, payload: { url: `${url}-new`, group: 'B' } });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ url: `${url}-new`, group: 'B', active: true, updatedBy: 'seo@guvi.in' });
    expect((await app.inject({ method: 'POST', url: '/scan/pages', headers: json, payload: { url: `${url}-new`, group: 'A' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/scan/pages', headers: json, payload: { url: 'ftp://www.guvi.in/', group: 'A' } })).statusCode).toBe(400);
    const id = added.json().id as string;
    const patched = await app.inject({ method: 'PATCH', url: `/scan/pages/${id}`, headers: json, payload: { group: 'A', active: false } });
    expect(patched.json()).toMatchObject({ group: 'A', active: false });
    expect((await app.inject({ method: 'PATCH', url: '/scan/pages/000000000000000000000000', headers: json, payload: { active: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/scan/pages/${id}`, headers: json, payload: {} })).statusCode).toBe(400);
    // A page turned off while its issue is open keeps its row, with the issue, so it is not forgotten.
    await store.addIssue({ url: `${url}-new`, strategy: 'mobile', issueNumber: 7, issueUrl: 'https://github.com/test/psi-api/issues/7', state: 'open', openedAt: clock, closedAt: null, openScanId: istDate(clock), baseline: { score: 90, lcp: null, tbt: null, cls: null, fcp: null, speedIndex: null, verdict: 'PASS', reportId: null, days: 3 }, goodDays: 0, lastGoodScanId: null });
    const withIssue = (await app.inject({ method: 'GET', url: '/scan' })).json();
    expect(withIssue.results.find((row: { url: string }) => row.url === `${url}-new`)).toMatchObject({ mobile: { status: null, issue: { issueNumber: 7 } } });
    const pages = (await app.inject({ method: 'GET', url: '/scan/pages' })).json();
    expect(pages.pages.find((page: { id: string }) => page.id === id)).toMatchObject({ active: false });
    expect(pages.groupBChangedAt).not.toBeNull();
    await app.close();
  });
});
