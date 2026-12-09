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
import { FileStore } from '../src/report-store.js';
import { buildServer } from '../src/server.js';
import { DailyScan, LEASE_MS, MAX_TRIES, type MeasureResult } from '../src/scan/daily-scan.js';
import type { IssueClient } from '../src/scan/github.js';
import { istDate, type ItemMetrics } from '../src/scan/rules.js';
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
  opened: Array<{ title: string; body: string; labels: string[] }> = [];
  comments: Array<{ number: number; body: string }> = [];
  closed: number[] = [];
  async open(title: string, body: string, labels: string[]) {
    this.opened.push({ title, body, labels });
    return { number: 100 + this.opened.length, url: `https://github.com/test/psi-api/issues/${100 + this.opened.length}` };
  }
  async comment(number: number, body: string) {
    this.comments.push({ number, body });
  }
  async close(number: number) {
    this.closed.push(number);
  }
}

const metrics = (score: number, verdict: 'PASS' | 'FAIL' = 'PASS'): ItemMetrics => ({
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
  // 07:30 IST on a random day between 2200 and about 2470: no other run uses it.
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
  async function scanDay(scan: DailyScan, offsetDays: number, score: number, confirmScore = score, verdict: 'PASS' | 'FAIL' = 'PASS') {
    const start = clock;
    clock = new Date(start.getTime() + offsetDays * DAY);
    const { started, scanId } = await scan.runNow('test');
    expect(started).toBe(true);
    for (;;) {
      const item = await store.claim(scanId, scan.owner, clock, LEASE_MS);
      if (!item) break;
      const result: MeasureResult = { reportId: `${item.kind}-${scanId}`, metrics: metrics(item.kind === 'confirm' ? confirmScore : score, verdict) };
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
    clock = new Date(Date.UTC(2200, 0, 1, 2, 0) + randomInt(0, 100_000) * DAY);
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

  it('measures an item with one runReport, saves its report, and finishes the scan', async () => {
    const url = await onlyPage('measure');
    const scan = scanWith(null, `measure-${tag}`);
    const { scanId } = await scan.runNow('test');
    await scan.drain();
    const [item] = await store.items(scanId);
    expect(item).toMatchObject({ url, status: 'done', tries: 1, drop: false, baseline: null });
    expect(item!.score).toBeGreaterThan(0);
    expect(['PASS', 'FAIL']).toContain(item!.verdict);
    expect(await new FileStore(dir).loadReport(item!.reportId!)).not.toBeNull();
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
    expect(state.issues).toEqual({ on: false, repo: null });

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
