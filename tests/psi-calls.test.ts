/**
 * Item 7: the server's daily count of PSI requests. The counter runs on the dev MongoDB (PSI-API-test),
 * skipped when MONGODB_URI is not set; the quota setting and /health need no database.
 */
import 'dotenv/config';
import { randomInt } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeMongo, connectMongo, findOne, getDBName } from '../src/db/mongo.js';
import { DEFAULT_PSI_DAILY_QUOTA, PsiCallCounter, psiDailyQuotaFromEnv } from '../src/psi-calls.js';
import { FileStore } from '../src/report-store.js';
import { buildServer } from '../src/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ALL = JSON.parse(readFileSync(path.join(here, 'fixtures', 'raw-all-categories-real.json'), 'utf8'));
const hasMongo = Boolean(process.env.MONGODB_URI);
const DAY = 24 * 3600 * 1000;

describe('PSI_DAILY_QUOTA', () => {
  it('defaults to 25,000, takes a whole number above 0, and warns on anything else without naming the value', () => {
    expect(psiDailyQuotaFromEnv({})).toEqual({ value: DEFAULT_PSI_DAILY_QUOTA, warning: null });
    expect(psiDailyQuotaFromEnv({ PSI_DAILY_QUOTA: ' 50000 ' })).toEqual({ value: 50_000, warning: null });
    for (const bad of ['-7', '1.5', 'lots', '777abc']) {
      const parsed = psiDailyQuotaFromEnv({ PSI_DAILY_QUOTA: bad });
      expect(parsed.value).toBe(DEFAULT_PSI_DAILY_QUOTA);
      expect(parsed.warning).toContain('PSI_DAILY_QUOTA is not a whole number above 0');
      expect(parsed.warning).not.toContain(bad);
    }
    expect(psiDailyQuotaFromEnv({ PSI_DAILY_QUOTA: '0' }).value).toBe(DEFAULT_PSI_DAILY_QUOTA);
    // Number() reads these as whole numbers; they are not digits (code review #6).
    for (const odd of ['1e4', '0x10', '0b1', '+5']) expect(psiDailyQuotaFromEnv({ PSI_DAILY_QUOTA: odd }).value).toBe(DEFAULT_PSI_DAILY_QUOTA);
  });
});

describe('the daily PSI call count in /health and the measurements', () => {
  let dir: string;
  let previous: Record<string, string | undefined>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'psi-api-psi-calls-'));
    previous = { PSI_DATA_DIR: process.env.PSI_DATA_DIR, PSI_API_KEY: process.env.PSI_API_KEY };
    process.env.PSI_DATA_DIR = dir;
    process.env.PSI_API_KEY = 'test-key';
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('keeps the old /health fields and adds the count and the quota: both null without a counter', async () => {
    const app = buildServer({ store: new FileStore() });
    const body = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(body).toMatchObject({ status: 'ok', apiKeyConfigured: true, activeJobs: 0, psiCallsToday: null, psiDailyQuota: null });
    expect(body).toHaveProperty('uptimeSeconds');
    expect(body).toHaveProperty('cacheEntries');
    await app.close();
  });

  it('counts each request a measurement sends, a retry too, and a failing count fails nothing', async () => {
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      // The first request gets a 503 and is retried: 3 runs send 4 requests.
      if (sent === 1) return new Response(JSON.stringify({ error: { code: 503, message: 'busy' } }), { status: 503 });
      const raw = JSON.parse(JSON.stringify(ALL));
      raw.lighthouseResult.fetchTime = `2026-11-27T11:00:0${sent}.000Z`;
      return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    let counted = 0;
    const psiCalls = {
      count: () => {
        counted += 1;
        throw new Error('the count could not be saved');
      },
      today: () => counted,
    } as unknown as PsiCallCounter;
    const app = buildServer({ store: new FileStore(), fetchImpl, sleepImpl: async () => {}, psiCalls, psiDailyQuota: 40_000 });
    const measured = await app.inject({ method: 'POST', url: '/report', payload: { url: 'https://www.guvi.in/zen-class/', runs: 3, save: false } });
    expect(measured.statusCode).toBe(200);
    expect(sent).toBe(4);
    expect(counted).toBe(4);
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ psiCallsToday: 4, psiDailyQuota: 40_000 });
    await app.close();
  });

  it('logs a failed read once per 10 minutes, apart from failed counts, and a logger that throws fails nothing (code review 19 Dec #6)', async () => {
    const db = () => {
      throw new Error('no database');
    };
    const warnings: string[] = [];
    const broken = new PsiCallCounter({ warn: (message) => warnings.push(message), db });
    await broken.refresh();
    await broken.refresh();
    broken.count();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings).toEqual(["could not read today's PSI call count: no database", 'could not count a PSI request (the measurement goes on): no database']);
    const throwing = () => {
      throw new Error('no logger');
    };
    await expect(new PsiCallCounter({ warn: throwing, db }).refresh()).resolves.toBeUndefined();
  });
});

describe.skipIf(!hasMongo)('PsiCallCounter on the dev MongoDB', () => {
  let previousDb: string | undefined;
  // A day no other run uses: counts never mix across test runs.
  let clock = new Date(Date.UTC(2300, 0, 1, 6, 0) + randomInt(0, 2_000_000) * DAY);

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

  it('counts per India day, also from two processes at once on a new day', async () => {
    expect(getDBName()).toBe('PSI-API-test');
    const warnings: string[] = [];
    const one = new PsiCallCounter({ warn: (message) => warnings.push(message), now: () => clock });
    const two = new PsiCallCounter({ warn: (message) => warnings.push(message), now: () => clock });
    expect(await one.calls()).toBe(0);
    // The first requests of a day from two processes at once: both upserts land, none lost.
    await Promise.all([one.add(clock), two.add(clock), one.add(clock), two.add(clock)]);
    expect(await two.calls()).toBe(4);
    // /health's copy: the stored count, once read (code review #2).
    await one.refresh();
    expect(one.today()).toBe(4);
    // 23:59 India time is still the same day; 00:00 is the next.
    const lastMinute = new Date(Date.parse(`${clock.toISOString().slice(0, 10)}T23:59:00+05:30`));
    await one.add(lastMinute);
    expect(await one.calls(lastMinute)).toBe(5);
    // This process's own call shows in the copy at once, without a read.
    expect(one.today()).toBe(5);
    // The day's updatedAt is its latest counted request, even when an older one lands last (code review #7).
    await one.add(new Date(lastMinute.getTime() - 3_600_000));
    expect(await one.calls(lastMinute)).toBe(6);
    const day = await findOne<{ updatedAt: Date }>(getDBName(), 'psiCalls', { _id: lastMinute.toISOString().slice(0, 10) } as never);
    expect(day?.updatedAt).toEqual(lastMinute);
    clock = new Date(lastMinute.getTime() + 60_000);
    expect(await one.calls()).toBe(0);
    // A new India day: yesterday's copy is not today's count; it is read again.
    expect(one.today()).toBeNull();
    await one.refresh();
    expect(one.today()).toBe(0);
    await one.add(clock);
    expect(await one.calls()).toBe(1);
    expect(one.today()).toBe(1);
    // Over a minute old: /health still answers from memory at once, and starts a read in the background.
    await two.add(clock);
    clock = new Date(clock.getTime() + 61_000);
    expect(one.today()).toBe(1);
    await one.refresh();
    expect(one.today()).toBe(2);
    expect(warnings).toEqual([]);
  });

  it('keeps the copy at the stored count when a read and this process\'s calls cross (code review 19 Dec #5)', async () => {
    clock = new Date(clock.getTime() + 2 * DAY);
    const one = new PsiCallCounter({ warn: () => undefined, now: () => clock });
    const two = new PsiCallCounter({ warn: () => undefined, now: () => clock });
    // The copy takes each write's count, with the other process's calls in it: from the day's first call (no read
    // yet), and later, where a +1 could be held or overwritten by a read in flight.
    await two.add(clock);
    await one.add(clock);
    expect(one.today()).toBe(2);
    await two.add(clock);
    await one.add(clock);
    expect(one.today()).toBe(4);
    // A read that started before the last call and lands after it does not lower the copy: its older answer stands in
    // for the database's. The first refresh only lets any read in flight land.
    await one.refresh();
    const stale = vi.spyOn(one, 'calls').mockResolvedValueOnce(3);
    await one.refresh();
    stale.mockRestore();
    expect(one.today()).toBe(4);
  });

  it('logs a failed count once, never throws from count(), and answers null when the count cannot be read', async () => {
    const warnings: string[] = [];
    let tries = 0;
    const broken = new PsiCallCounter({
      warn: (message) => warnings.push(message),
      now: () => clock,
      db: () => {
        tries += 1;
        throw new Error('no database');
      },
    });
    expect(() => broken.count()).not.toThrow();
    broken.count();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings).toEqual(['could not count a PSI request (the measurement goes on): no database']);
    // A count that cannot be read: /health says null, and the read never throws.
    expect(broken.today()).toBeNull();
    await broken.refresh();
    expect(broken.today()).toBeNull();
    // After a failed read, /health tries again a minute later, not on every request (code review at 305588d, #2).
    const before = tries;
    broken.today();
    broken.today();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tries).toBe(before);
    clock = new Date(clock.getTime() + 61_000);
    broken.today();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tries).toBe(before + 1);
  });

  it('counts a run end to end: POST /report on the server, the day in MongoDB, then /health (self-review 69a08f0 #1)', async () => {
    clock = new Date(clock.getTime() + 2 * DAY);
    const dir = await mkdtemp(path.join(tmpdir(), 'psi-api-psi-calls-e2e-'));
    const warnings: string[] = [];
    // The server's own wiring and a real counter; only Google is faked.
    const counter = new PsiCallCounter({ warn: (message) => warnings.push(message), now: () => clock });
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      const raw = JSON.parse(JSON.stringify(ALL));
      raw.lighthouseResult.fetchTime = `2026-11-27T11:00:0${sent}.000Z`;
      return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const app = buildServer({ store: new FileStore(dir), fetchImpl, sleepImpl: async () => {}, psiCalls: counter, psiDailyQuota: 40_000 });
    try {
      // force: the server's report cache is shared by every server in this file, and another test may measure this page.
      const measured = await app.inject({ method: 'POST', url: '/report', payload: { url: 'https://www.guvi.in/courses/', runs: 3, save: false, force: true } });
      expect(measured.statusCode).toBe(200);
      expect(sent).toBe(3);
      // The counts are written in the background: the day's document reaches 3, then /health shows it.
      await vi.waitFor(async () => expect(await counter.calls()).toBe(3), { timeout: 10_000, interval: 100 });
      await vi.waitFor(async () => expect((await app.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ psiCallsToday: 3, psiDailyQuota: 40_000 }), { timeout: 10_000, interval: 100 });
      expect(warnings).toEqual([]);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
    // Room for both waits on a slow database, so a failure names the wait that ran out (self-review 2 at 305588d).
  }, 30_000);
});
