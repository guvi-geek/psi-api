/**
 * The daily scan's MongoDB documents (#20). One small document per item, no
 * growing arrays. Writes are inserts, `$set` updates and upserts only: nothing
 * is deleted, dropped or `$unset`. A page leaves the scan with `active: false`.
 */
import { ObjectId, type Filter } from 'mongodb';
import { atomicUpsert, claimOne, count, find, findOne, getDBName, insert, insertMany, update } from '../db/mongo.js';
import type { IndexSpec } from '../db/mongo-store.js';
import { PSI_CALLS_COLLECTION } from '../psi-calls.js';
import type { Strategy } from '../types.js';
import { judgedGood, LAST_GOOD_LOOKBACK_DAYS, nextDay, type Baseline, type DropKind, type ItemMetrics } from './rules.js';

export const SCAN_COLLECTIONS = {
  pages: 'scanPages',
  settings: 'scanSettings',
  runs: 'scanRuns',
  items: 'scanItems',
  issues: 'perfIssues',
  /** One record a day for a late scan's alert issue. Keyed by `_id`, so it needs no index of its own. */
  alerts: 'scanAlerts',
  /** One record a week for the weekly digest issue (item 8). Keyed by `_id` too. */
  digests: 'scanDigests',
} as const;

/**
 * The weekly digest of one week (item 8). `_id` is `digest-<monday>` (the IST Monday it opens on), so two
 * ticks or two processes can never open two digests for one week, with no index to add first.
 */
export interface ScanDigest {
  _id: string;
  monday: string;
  /** "2026-W51", for reading the record. */
  isoWeek: string;
  /**
   * `opening`: claimed, the issue not opened yet, or its open failed. The claim is kept either way; once it is older
   * than the lease it is retaken, and the issue is looked for by title before another is opened. `skipped`: a past
   * week whose open never succeeded and whose issue was not found on GitHub.
   */
  state: 'opening' | 'open' | 'closed' | 'skipped';
  claimedAt: Date;
  /** The first claim's time: the digest's opening time when an earlier try's issue is found later and the record has no triedAt (second review #3). */
  firstClaimedAt?: Date | null;
  /**
   * The latest try's time, kept before it calls GitHub: its body counts perf issues up to it, so it is the digest's
   * opening time when that try's issue is found later (code review 19 Dec #4).
   */
  triedAt?: Date | null;
  /** When a tick or process took the close: a lease, so a failing close is tried every 10 minutes (second review #5). */
  closingAt?: Date | null;
  issueNumber: number | null;
  issueUrl: string | null;
  openedAt: Date | null;
  closedAt: Date | null;
}

const digestId = (monday: string) => `digest-${monday}`;

/**
 * The alert for one scan day that was not finished in time. `_id` is `stall-<scanId>`: MongoDB keeps
 * `_id` unique, so two ticks or two processes can never open two alerts for one day, without an index
 * that `npm run db:indexes` would have to add first.
 */
export interface ScanAlert {
  _id: string;
  scanId: string;
  /**
   * `opening`: claimed, the GitHub issue not opened yet, or its open failed. The claim is kept either way; once it is
   * older than the lease, it is retaken, and the issue is looked for by title before another is opened. `closed` with
   * no issue number: an alert that never opened, closed once its day no longer needed one. Like any closed alert, it
   * ends that day's alerts: a later Retry of the day that hangs opens none (follow-up self-review #6).
   */
  state: 'opening' | 'open' | 'closed';
  claimedAt: Date;
  issueNumber: number | null;
  issueUrl: string | null;
  openedAt: Date | null;
  closedAt: Date | null;
  /** When the closing comment was posted. Set, the comment is not posted again when the close itself failed. */
  endCommentedAt?: Date | null;
  /** When a tick or process took the close (comment, then close): a lease, so only one of them closes it. */
  closingAt?: Date | null;
}

const alertId = (scanId: string) => `stall-${scanId}`;

/** Created by `npm run db:indexes`; without them the server starts with the daily scan off. */
export const SCAN_INDEXES: IndexSpec[] = [
  { collection: SCAN_COLLECTIONS.pages, keys: { url: 1 }, unique: true },
  { collection: SCAN_COLLECTIONS.runs, keys: { scanId: 1 }, unique: true },
  { collection: SCAN_COLLECTIONS.items, keys: { scanId: 1, status: 1 }, unique: false },
  { collection: SCAN_COLLECTIONS.items, keys: { url: 1, strategy: 1, finishedAt: -1 }, unique: false },
  { collection: SCAN_COLLECTIONS.issues, keys: { url: 1, strategy: 1, state: 1 }, unique: false },
];

export type PageGroup = 'A' | 'B';

export interface ScanPage {
  _id?: ObjectId;
  url: string;
  group: PageGroup;
  active: boolean;
  addedAt: Date;
  updatedAt: Date;
  updatedBy: string;
}

export interface ScanSettings {
  /** "daily": the server's settings. Tests use their own name, so they never switch a server's scan on. */
  name: string;
  enabled: boolean;
  /** `HH:MM`, India time. */
  timeIst: string;
  strategies: Strategy[];
  runs: number;
  updatedAt: Date | null;
  updatedBy: string | null;
  /**
   * When the scan was last switched from off to on. A day whose scan time came before this was not meant
   * to be scanned, so it is never reported as late. Missing: settings saved before this was recorded.
   */
  enabledAt?: Date | null;
}

export const DEFAULT_SETTINGS: ScanSettings = {
  name: 'daily',
  enabled: false,
  timeIst: '07:00',
  strategies: ['mobile', 'desktop'],
  runs: 10,
  updatedAt: null,
  updatedBy: null,
};

export type RunStatus = 'running' | 'done' | 'stopped';

export interface ScanRun {
  scanId: string;
  status: RunStatus;
  trigger: 'schedule' | 'manual';
  startedBy: string;
  startedAt: Date;
  finishedAt: Date | null;
  /**
   * When the run first finished. Set once, unlike finishedAt, which Retry and a late second run clear
   * when they reopen the run. Missing or null: never finished yet. Cleared only when an empty run
   * (no items) starts again as a new scan (createScan): its empty finish says nothing about the scan.
   */
  firstFinishedAt?: Date | null;
  /**
   * When the run was last reopened after finishing (Retry, or a second run queued to a done run).
   * A run that first finished on time and was reopened after its deadline is not late; one reopened
   * before its deadline is judged as any running scan, so a Retry that hangs still raises an alert.
   * Cleared, with firstFinishedAt, when an empty run starts again as a new scan.
   */
  reopenedAt?: Date | null;
  total: number;
  done: number;
  failed: number;
}

export type ItemStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped';

export interface ScanItem extends Partial<ItemMetrics> {
  _id?: ObjectId;
  scanId: string;
  url: string;
  group: PageGroup;
  strategy: Strategy;
  /** `confirm` is the second run of a drop, the same day. */
  kind: 'scan' | 'confirm';
  /** Claim order: mobile items first, confirmations last. */
  order: number;
  status: ItemStatus;
  tries: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  reportId: string | null;
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** What this day was compared with; null before BASELINE_MIN_DAYS days. */
  baseline: Baseline | null;
  delta: number | null;
  drop: boolean;
  /** On a scan item: whether its second run confirmed the drop. */
  confirmed?: boolean;
  /** On a confirm item: the scan item's report. */
  scanReportId?: string;
}

export interface PerfIssue {
  _id?: ObjectId;
  url: string;
  strategy: Strategy;
  issueNumber: number;
  issueUrl: string;
  state: 'open' | 'closed';
  openedAt: Date;
  closedAt: Date | null;
  openScanId: string;
  /** Frozen when the issue opens: failing days must not pull it down and fake a recovery. */
  baseline: Baseline;
  goodDays: number;
  lastGoodScanId: string | null;
  /** Set once the recovery comment is posted, so a failed close does not post it twice. */
  recoveryCommented?: boolean;
  /** The Lighthouse version a "cannot close by itself" comment was posted for, so it is posted once per version. */
  versionNoted?: string;
  /**
   * What opened the issue: the verdict turning from PASS to FAIL, or the score falling. After a
   * Lighthouse update only a verdict issue can be judged, by the verdict. Missing on issues
   * opened before this was stored: they wait, as a score issue does.
   */
  openedBy?: DropKind;
}

/** The MongoDB side of the daily scan, in the server's database. */
export class ScanStore {
  constructor(private readonly settingsName = 'daily') {}

  private get db() {
    return getDBName();
  }

  async settings(): Promise<ScanSettings> {
    const doc = await findOne<ScanSettings>(this.db, SCAN_COLLECTIONS.settings, { name: this.settingsName }, { projection: { _id: 0 } });
    return { ...DEFAULT_SETTINGS, name: this.settingsName, ...(doc ?? {}) };
  }

  async saveSettings(change: Partial<Pick<ScanSettings, 'enabled' | 'timeIst' | 'strategies'>>, by: string, now: Date) {
    // Only the fields sent are written: two people changing different settings keep both changes.
    // A field never written reads as its default (settings()).
    const fields = { ...change, updatedAt: now, updatedBy: by };
    if (change.enabled === true) await this.switchOn(fields, now);
    else await update<ScanSettings>(this.db, SCAN_COLLECTIONS.settings, { name: this.settingsName }, fields, { upsert: true });
    return this.settings();
  }

  /**
   * A save that turns the scan on. It records `enabledAt` only when the scan really goes from off to on,
   * decided by the write itself, not by a read before it: two people saving at once (one off, one on)
   * cannot leave it on with an old `enabledAt`. Each write matches only the state it expects; if another
   * save changed that state in between, it tries again. A first save (no settings yet) inserts them.
   */
  private async switchOn(fields: Partial<ScanSettings>, now: Date): Promise<void> {
    const name = this.settingsName;
    for (let tries = 0; tries < 5; tries++) {
      // Off (or never set): this save switches it on.
      const switched = await update<ScanSettings>(this.db, SCAN_COLLECTIONS.settings, { name, enabled: { $ne: true } } as Filter<ScanSettings>, { ...fields, enabledAt: now });
      if (switched.matchedCount === 1) return;
      // Already on: keep its enabledAt.
      const kept = await update<ScanSettings>(this.db, SCAN_COLLECTIONS.settings, { name, enabled: true }, fields);
      if (kept.matchedCount === 1) return;
      // No settings yet: insert them, switched on now. The filter's `name` goes into the inserted document by itself.
      // The settings collection has no unique index on `name`: two first-ever saves at the same instant could each
      // insert a document, and settings() then reads either. That gap is older than this code; closing it needs a
      // unique index created by `npm run db:indexes` before the deploy, or the daily scan starts switched off.
      const inserted = await atomicUpsert<ScanSettings>(this.db, SCAN_COLLECTIONS.settings, { name }, { ...fields, enabledAt: now });
      if (inserted.upsertedCount === 1) return;
    }
    throw new Error('the scan settings kept changing while saving; try again');
  }

  pages(): Promise<ScanPage[]> {
    return find<ScanPage>(this.db, SCAN_COLLECTIONS.pages, {}, { sort: { group: 1, url: 1 } });
  }

  /** Adds a page; false when its address is already in the list. */
  async addPage(url: string, group: PageGroup, by: string, now: Date): Promise<boolean> {
    try {
      const result = await atomicUpsert<ScanPage>(this.db, SCAN_COLLECTIONS.pages, { url }, {
        group,
        active: true,
        addedAt: now,
        updatedAt: now,
        updatedBy: by,
      });
      return result.upsertedCount === 1;
    } catch (error) {
      // Two adds of the same page at once: the unique index lets one in, and the other is "already listed".
      if ((error as { code?: unknown } | null)?.code === 11000) return false;
      throw error;
    }
  }

  /** Changes a page's group or turns it on or off; null when there is no such page. */
  async updatePage(id: string, change: Partial<Pick<ScanPage, 'group' | 'active'>>, by: string, now: Date): Promise<ScanPage | null> {
    if (!ObjectId.isValid(id)) return null;
    const _id = new ObjectId(id);
    const result = await update<ScanPage>(this.db, SCAN_COLLECTIONS.pages, { _id }, { ...change, updatedAt: now, updatedBy: by });
    if (result.matchedCount === 0) return null;
    return findOne<ScanPage>(this.db, SCAN_COLLECTIONS.pages, { _id });
  }

  run(scanId: string): Promise<ScanRun | null> {
    return findOne<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId }, { projection: { _id: 0 } });
  }

  /**
   * The scan days around `date`, for stepping through past scans: the newest before it, the oldest
   * after it (up to `today`), and the first day of all. Each is one read on the unique scanId index.
   */
  async neighbourDays(date: string, today: string): Promise<{ previous: string | null; next: string | null; first: string | null }> {
    const one = async (filter: Filter<ScanRun>, order: 1 | -1) => {
      const [run] = await find<ScanRun>(this.db, SCAN_COLLECTIONS.runs, filter, { projection: { _id: 0, scanId: 1 }, sort: { scanId: order }, limit: 1 });
      return run?.scanId ?? null;
    };
    // A run with no items (no page was on) is no scan, as the scan itself treats it (code review 8, #4).
    const [previous, next, first] = await Promise.all([
      one({ scanId: { $lt: date }, total: { $gt: 0 } }, -1),
      one({ scanId: { $gt: date, $lte: today }, total: { $gt: 0 } }, 1),
      one({ total: { $gt: 0 } }, 1),
    ]);
    return { previous, next, first };
  }

  /** The newest scan up to today. */
  async latestRun(today: string): Promise<ScanRun | null> {
    const [run] = await find<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId: { $lte: today } }, { projection: { _id: 0 }, sort: { scanId: -1 }, limit: 1 });
    return run ?? null;
  }

  /**
   * Starts the scan of `scanId` with these items, unless it exists. The upsert on the
   * unique scanId makes this safe against a restart or a second process: only one
   * caller creates the scan, and only that caller queues its items.
   */
  async createScan(scanId: string, items: ScanItem[], trigger: ScanRun['trigger'], by: string, now: Date): Promise<boolean> {
    // Two starts of the same day at once (Run now and the minute tick): MongoDB 3.6 does not retry
    // the losing upsert, which fails on the unique scanId. That is "already exists", not an error.
    const created = await atomicUpsert<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId }, {
      status: 'running',
      trigger,
      startedBy: by,
      startedAt: now,
      finishedAt: null,
      total: items.length,
      done: 0,
      failed: 0,
    }).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === 11000) return { upsertedCount: 0 };
      throw error;
    });
    if (created.upsertedCount !== 1) {
      // A day whose scan had no items (no page was on) has not been scanned: it may start again.
      // The match on total 0 is one conditional write, so only one caller restarts it.
      const restarted = await update<ScanRun>(
        this.db,
        SCAN_COLLECTIONS.runs,
        { scanId, total: 0, status: { $in: ['done', 'stopped'] } },
        // A new scan: the empty run's finish and reopen times go with it, or its empty finish before the deadline
        // would excuse this scan from the late-scan alert all day (code review #3).
        { status: 'running', trigger, startedBy: by, startedAt: now, finishedAt: null, firstFinishedAt: null, reopenedAt: null, total: items.length, done: 0, failed: 0 },
      );
      if (restarted.matchedCount !== 1) return false;
    }
    // An earlier day that never finished (the server was down) stops here: its leftover items are skipped.
    await update<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId: { $lt: scanId }, status: 'queued' }, { status: 'skipped' }, { multi: true });
    await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId: { $lt: scanId }, status: 'running' }, { status: 'stopped', finishedAt: now }, { multi: true });
    if (items.length > 0) await insertMany<ScanItem>(this.db, SCAN_COLLECTIONS.items, items);
    return true;
  }

  /** The scan a worker takes items from: the newest one still running, up to today. */
  async activeScanId(today: string): Promise<string | null> {
    const [run] = await find<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { status: 'running', scanId: { $lte: today } }, { projection: { scanId: 1 }, sort: { scanId: -1 }, limit: 1 });
    return run?.scanId ?? null;
  }

  /** Takes the next queued item of a scan with a lease, or null when none is queued. */
  claim(scanId: string, owner: string, now: Date, leaseMs: number): Promise<ScanItem | null> {
    return claimOne<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { scanId, status: 'queued' },
      { set: { status: 'running', leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs), startedAt: now }, inc: { tries: 1 } },
      { order: 1 },
    );
  }

  /** Items whose lease ran out go back to the queue, or fail after `maxTries`. */
  async expireLeases(scanId: string, now: Date, maxTries: number): Promise<void> {
    const expired = { scanId, status: 'running' as const, leaseUntil: { $lt: now } };
    await update<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { ...expired, tries: { $gte: maxTries } },
      { status: 'failed', error: 'the run stopped before it finished (lease expired)', finishedAt: now, leaseOwner: null },
      { multi: true },
    );
    await update<ScanItem>(this.db, SCAN_COLLECTIONS.items, { ...expired, tries: { $lt: maxTries } }, { status: 'queued', leaseOwner: null, leaseUntil: null }, { multi: true });
  }

  /** Extends this owner's lease while its item is still being measured. */
  async renewLease(item: ScanItem, owner: string, now: Date, leaseMs: number): Promise<void> {
    await update<ScanItem>(this.db, SCAN_COLLECTIONS.items, { _id: item._id, status: 'running', leaseOwner: owner }, { leaseUntil: new Date(now.getTime() + leaseMs) });
  }

  /** Writes an item's result while this owner still holds its lease; false when the lease was lost. */
  async finishItem(item: ScanItem, owner: string, fields: Partial<ScanItem>): Promise<boolean> {
    const result = await update<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { _id: item._id, status: 'running', leaseOwner: owner },
      { ...fields, status: 'done', leaseOwner: null, leaseUntil: null },
    );
    return result.matchedCount === 1;
  }

  async failItem(item: ScanItem, owner: string, error: string, maxTries: number, now: Date): Promise<void> {
    const last = item.tries >= maxTries;
    await update<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { _id: item._id, status: 'running', leaseOwner: owner },
      // A try that failed goes behind every first try (orders under 2000) but before second runs (100,000+),
      // so a short PSI outage does not use up both tries within seconds.
      { status: last ? 'failed' : 'queued', error, leaseOwner: null, leaseUntil: null, ...(last ? { finishedAt: now } : { order: item.order + 50_000 }) },
    );
  }

  /**
   * Claims a scan's one repair: true for the single caller that may add its missing items,
   * so two processes never add the same items twice.
   */
  async claimRepair(scanId: string, now: Date, leaseMs: number): Promise<boolean> {
    // A lease, not a one-time flag: a claim never taken (null), given back after a failed repair (null),
    // or older than the lease (its holder crashed, or lost the connection it would give it back on).
    const result = await update<ScanRun & { repairedAt: Date | null }>(
      this.db,
      SCAN_COLLECTIONS.runs,
      { scanId, status: 'running', $or: [{ repairedAt: null }, { repairedAt: { $lt: new Date(now.getTime() - leaseMs) } }] } as Partial<ScanRun>,
      { repairedAt: now },
    );
    return result.matchedCount === 1;
  }

  /** Gives back the repair claim after a failed repair, so the next tick tries again. */
  async releaseRepair(scanId: string): Promise<void> {
    await update<ScanRun & { repairedAt: Date | null }>(this.db, SCAN_COLLECTIONS.runs, { scanId }, { repairedAt: null });
  }

  /** Every report the daily scan saved: each item's own report, and the one a second run confirmed against. */
  async scanReportIds(): Promise<string[]> {
    const items = await find<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { $or: [{ reportId: { $ne: null } }, { scanReportId: { $exists: true } }] } as Filter<ScanItem>,
      { projection: { _id: 0, reportId: 1, scanReportId: 1 } },
    );
    const ids = new Set<string>();
    for (const item of items) {
      if (item.reportId) ids.add(item.reportId);
      if (item.scanReportId) ids.add(item.scanReportId);
    }
    return [...ids];
  }

  /**
   * Claims the right to open the late-scan alert of a day. 'new' or 'retaken' for one caller only: the first to
   * insert the day's record, or a later one when the record is still `opening` and its claim is older
   * than `leaseMs` (the holder crashed, its open failed, or its record of the opened issue failed). 'retaken' tells
   * the caller to look for an issue an earlier try may have opened before opening another.
   */
  async claimAlert(scanId: string, now: Date, leaseMs: number): Promise<'new' | 'retaken' | false> {
    try {
      const inserted = await atomicUpsert<ScanAlert>(
        this.db,
        SCAN_COLLECTIONS.alerts,
        { _id: alertId(scanId) },
        { scanId, state: 'opening', claimedAt: now, issueNumber: null, issueUrl: null, openedAt: null, closedAt: null },
      );
      if (inserted.upsertedCount === 1) return 'new';
    } catch (error) {
      // Two inserts at once: the other one won.
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      return false;
    }
    const retaken = await update<ScanAlert>(
      this.db,
      SCAN_COLLECTIONS.alerts,
      { _id: alertId(scanId), state: 'opening', claimedAt: { $lt: new Date(now.getTime() - leaseMs) } },
      { claimedAt: now },
    );
    // Retaken: an earlier try may have opened the issue on GitHub without recording it.
    return retaken.matchedCount === 1 ? 'retaken' : false;
  }

  /** The digest record of a week, or null before it is claimed. */
  digest(monday: string): Promise<ScanDigest | null> {
    return findOne<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { _id: digestId(monday) });
  }

  /**
   * Claims the right to open a week's digest: as claimAlert, for the week's record. 'retaken': an earlier try may have
   * opened the issue on GitHub without recording it, so the caller looks for it first (item 8 code review #1).
   */
  async claimDigest(monday: string, week: string, now: Date, leaseMs: number): Promise<'new' | 'retaken' | false> {
    try {
      const inserted = await atomicUpsert<ScanDigest>(
        this.db,
        SCAN_COLLECTIONS.digests,
        { _id: digestId(monday) },
        { monday, isoWeek: week, state: 'opening', claimedAt: now, firstClaimedAt: now, issueNumber: null, issueUrl: null, openedAt: null, closedAt: null },
      );
      if (inserted.upsertedCount === 1) return 'new';
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      return false;
    }
    const retaken = await update<ScanDigest>(
      this.db,
      SCAN_COLLECTIONS.digests,
      { _id: digestId(monday), state: 'opening', claimedAt: { $lt: new Date(now.getTime() - leaseMs) } },
      { claimedAt: now },
    );
    return retaken.matchedCount === 1 ? 'retaken' : false;
  }

  async markDigestOpen(monday: string, issueNumber: number, issueUrl: string, now: Date): Promise<void> {
    await update<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { _id: digestId(monday) }, { state: 'open', issueNumber, issueUrl, openedAt: now });
  }

  /** Takes the close of an open digest for `leaseMs`: one caller only, and a close that fails waits for the lease. */
  async claimDigestClose(monday: string, now: Date, leaseMs: number): Promise<boolean> {
    const taken = await update<ScanDigest>(
      this.db,
      SCAN_COLLECTIONS.digests,
      { _id: digestId(monday), state: 'open', $or: [{ closingAt: null }, { closingAt: { $lt: new Date(now.getTime() - leaseMs) } }] } as Filter<ScanDigest>,
      { closingAt: now },
    );
    return taken.matchedCount === 1;
  }

  /**
   * Digests of the weeks from `since` up to before `monday` still `opening`, whose claim is older than `leaseMs`: an
   * open that failed late in its week.
   */
  staleOpeningDigests(since: string, monday: string, now: Date, leaseMs: number): Promise<ScanDigest[]> {
    return find<ScanDigest>(
      this.db,
      SCAN_COLLECTIONS.digests,
      { monday: { $gte: since, $lt: monday }, state: 'opening', claimedAt: { $lt: new Date(now.getTime() - leaseMs) } } as Filter<ScanDigest>,
      { sort: { monday: 1 } },
    );
  }

  /**
   * Keeps the time a try builds the week's digest from, while the week is still opening and the try still holds the
   * claim it took at `now` (claimDigest wrote `claimedAt: now`). False when another tick or process has taken it since.
   */
  async markDigestTried(monday: string, now: Date): Promise<boolean> {
    const kept = await update<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { _id: digestId(monday), state: 'opening', claimedAt: now }, { triedAt: now });
    return kept.matchedCount === 1;
  }

  /** A past week whose digest never opened and was not found on GitHub. */
  async markDigestSkipped(monday: string, now: Date): Promise<void> {
    await update<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { _id: digestId(monday), state: 'opening' }, { state: 'skipped', closedAt: now });
  }

  async markDigestClosed(monday: string, now: Date): Promise<void> {
    await update<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { _id: digestId(monday), state: 'open' }, { state: 'closed', closedAt: now });
  }

  /** Digests whose issue is open on GitHub, oldest week first. */
  openDigests(): Promise<ScanDigest[]> {
    return find<ScanDigest>(this.db, SCAN_COLLECTIONS.digests, { state: 'open' }, { sort: { monday: 1 } });
  }

  /** The newest digest before `monday` that opened an issue. */
  async lastDigestBefore(monday: string): Promise<ScanDigest | null> {
    const [last] = await find<ScanDigest>(
      this.db,
      SCAN_COLLECTIONS.digests,
      { monday: { $lt: monday }, issueNumber: { $ne: null } } as Filter<ScanDigest>,
      { sort: { monday: -1 }, limit: 1 },
    );
    return last ?? null;
  }

  /**
   * What a digest reads (item 8), between two scan days: the runs, the finished daily items (scanId and
   * status lead the { scanId, status } index), the late-scan alerts and the PSI calls counted. Perf issues
   * opened or closed between two times, and all those open now. The issues and alerts collections hold a
   * few documents a week, so they are read without an index of their own.
   */
  async digestReads(days: { from: string; to: string; itemsFrom: string }, times: { start: Date; end: Date }) {
    const issue = { projection: { issueNumber: 1, issueUrl: 1, url: 1, strategy: 1, openScanId: 1 } };
    const [runs, items, opened, closed, open, alerts, calls, before, tried] = await Promise.all([
      find<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId: { $gte: days.from, $lte: days.to } } as Filter<ScanRun>, { projection: { scanId: 1, status: 1, total: 1 } }),
      find<ScanItem>(
        this.db,
        SCAN_COLLECTIONS.items,
        { scanId: { $gte: days.itemsFrom, $lte: days.to }, status: 'done', kind: 'scan' } as Filter<ScanItem>,
        { projection: { scanId: 1, url: 1, strategy: 1, group: 1, verdict: 1 } },
      ),
      find<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { openedAt: { $gte: times.start, $lt: times.end } } as Filter<PerfIssue>, issue),
      find<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { closedAt: { $gte: times.start, $lt: times.end } } as Filter<PerfIssue>, issue),
      find<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { state: 'open' }, issue),
      find<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { scanId: { $gte: days.from, $lte: days.to }, issueNumber: { $ne: null } } as Filter<ScanAlert>),
      find<{ _id: string; calls: number }>(this.db, PSI_CALLS_COLLECTION, { _id: { $gte: days.from, $lte: days.to } }),
      // Any day counted before these: the counter was on, so a week with none counted had no calls.
      find<{ _id: string }>(this.db, PSI_CALLS_COLLECTION, { _id: { $lt: days.from } }, { projection: { _id: 1 }, limit: 1 }),
      // What the days' scans tried, finished or not: "no result" names only these (code review 19 Dec #3).
      find<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId: { $gte: days.from, $lte: days.to }, kind: 'scan' } as Filter<ScanItem>, { projection: { url: 1, strategy: 1 } }),
    ]);
    return { runs, items, opened, closed, open, alerts, calls, counted: before.length > 0, tried };
  }

  /**
   * Takes the close of an open alert (its comment, then the close) for `leaseMs`: true for one caller only, so two
   * ticks or two processes never both post the closing comment. A close that fails is taken again once the lease ends.
   */
  async claimAlertClose(scanId: string, now: Date, leaseMs: number): Promise<boolean> {
    const taken = await update<ScanAlert>(
      this.db,
      SCAN_COLLECTIONS.alerts,
      {
        _id: alertId(scanId),
        state: 'open',
        $or: [{ closingAt: null }, { closingAt: { $lt: new Date(now.getTime() - leaseMs) } }],
      } as Filter<ScanAlert>,
      { closingAt: now },
    );
    return taken.matchedCount === 1;
  }

  /**
   * Records the alert's issue. `onlyIfOpening`: only while the alert is still `opening`, so a caller whose claim may
   * have run out (a slow lookup) never reopens an alert another process has closed since (item 5 self-review #5).
   */
  async markAlertOpen(scanId: string, issueNumber: number, issueUrl: string, now: Date, onlyIfOpening = false): Promise<void> {
    const filter = onlyIfOpening ? { _id: alertId(scanId), state: 'opening' as const } : { _id: alertId(scanId) };
    await update<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, filter, { state: 'open', issueNumber, issueUrl, openedAt: now });
  }

  /** Records the closing comment, so a close that fails is tried again without posting the comment again. */
  async markAlertCommented(scanId: string, now: Date): Promise<void> {
    await update<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { _id: alertId(scanId), state: 'open' }, { endCommentedAt: now });
  }

  async markAlertClosed(scanId: string, now: Date): Promise<void> {
    await update<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { _id: alertId(scanId), state: 'open' }, { state: 'closed', closedAt: now });
  }

  /**
   * Alerts of the days from `since` still `opening` whose claim is older than `leaseMs`: an open that failed, or whose
   * reply was lost.
   */
  staleOpeningAlerts(since: string, now: Date, leaseMs: number): Promise<ScanAlert[]> {
    return find<ScanAlert>(
      this.db,
      SCAN_COLLECTIONS.alerts,
      { scanId: { $gte: since }, state: 'opening', claimedAt: { $lt: new Date(now.getTime() - leaseMs) } } as Filter<ScanAlert>,
      { sort: { scanId: 1 } },
    );
  }

  /** An alert that never opened, no longer needed and not found on GitHub: closed with no issue. */
  async markAlertDropped(scanId: string, now: Date): Promise<void> {
    await update<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { _id: alertId(scanId), state: 'opening' }, { state: 'closed', closedAt: now });
  }

  /** The late-scan alert record of a day, or null when none was claimed. */
  alert(scanId: string): Promise<ScanAlert | null> {
    return findOne<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { _id: alertId(scanId) });
  }

  /** Alerts whose issue is open on GitHub. */
  openAlerts(): Promise<ScanAlert[]> {
    return find<ScanAlert>(this.db, SCAN_COLLECTIONS.alerts, { state: 'open' }, { sort: { scanId: 1 } });
  }

  /**
   * How far a scan has got: its daily items by state, the second runs (confirm items) still queued or
   * running, which also keep a scan from finishing, and the item of either kind running longest. An item
   * with no start time cannot be the longest running: it is left out.
   */
  async progress(scanId: string): Promise<{
    done: number;
    failed: number;
    waiting: number;
    secondRuns: number;
    oldestRunning: Pick<ScanItem, 'url' | 'strategy' | 'kind' | 'startedAt' | 'leaseUntil'> | null;
  }> {
    const of = (kind: ScanItem['kind'], status: ItemStatus | ItemStatus[]) =>
      count<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, kind, status: Array.isArray(status) ? { $in: status } : status } as Filter<ScanItem>);
    const [done, failed, waiting, secondRuns, running] = await Promise.all([
      of('scan', 'done'),
      of('scan', 'failed'),
      of('scan', ['queued', 'running']),
      of('confirm', ['queued', 'running']),
      find<ScanItem>(
        this.db,
        SCAN_COLLECTIONS.items,
        { scanId, status: 'running', startedAt: { $ne: null } } as Filter<ScanItem>,
        { sort: { startedAt: 1 }, limit: 1, projection: { url: 1, strategy: 1, kind: 1, startedAt: 1, leaseUntil: 1 } },
      ),
    ]);
    return { done, failed, waiting, secondRuns, oldestRunning: running[0] ?? null };
  }

  /**
   * The items of a finished or stopped scan that never got a result: failed, skipped when the
   * scan was stopped, or left running by a process that died. A retry puts them back.
   */
  private retryFilter(scanId: string, now: Date) {
    return {
      scanId,
      // 'queued' too: under a scan that is not running, a queued item is one a Retry put back but could
      // not reopen the scan for (its second write failed). Only a scan that is not running is retried.
      $or: [{ status: { $in: ['failed', 'skipped', 'queued'] } }, { status: 'running', leaseUntil: { $lt: now } }],
    };
  }

  /** How many of a scan's items a retry would put back in the queue. */
  retryable(scanId: string, now: Date): Promise<number> {
    return count<ScanItem>(this.db, SCAN_COLLECTIONS.items, this.retryFilter(scanId, now) as Partial<ScanItem>);
  }

  /**
   * Puts those items back in the queue with fresh tries, inside the same scan, and reopens the
   * scan. Returns how many went back. Only a scan that is not running can be retried.
   */
  async retryItems(scanId: string, now: Date): Promise<number> {
    const run = await this.run(scanId);
    if (!run || (run.status !== 'done' && run.status !== 'stopped')) return 0;
    // Items first, then the scan. A worker only reads a running scan: queued items under a scan that is
    // still done wait unseen, and once the scan reopens they are there to claim. In the other order a
    // worker could find the reopened scan with nothing queued and mark it done again, stranding them.
    const result = await update<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      this.retryFilter(scanId, now) as Partial<ScanItem>,
      { status: 'queued', tries: 0, error: null, leaseOwner: null, leaseUntil: null, finishedAt: null },
      { multi: true },
    );
    // Matched, not modified: items already queued by a Retry whose reopen failed change nothing here,
    // but still need the scan reopened.
    if (result.matchedCount === 0) return 0;
    await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId, status: { $in: ['done', 'stopped'] } }, { status: 'running', finishedAt: null, reopenedAt: now });
    // The next day's scan, if it started meanwhile (a Retry at midnight), owns the workers: this day goes
    // back to stopped rather than stay running with no worker to finish it.
    const newer = await count<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId: nextDay(scanId) });
    if (newer > 0) {
      await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId, status: 'running' }, { status: 'stopped', finishedAt: now });
      return 0;
    }
    return result.matchedCount;
  }

  /** Adds a running scan's missing daily items, and sets its total to the full count. */
  async addItems(scanId: string, items: ScanItem[], total: number): Promise<void> {
    if (items.length > 0) await insertMany<ScanItem>(this.db, SCAN_COLLECTIONS.items, items);
    await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId }, { total });
  }

  async addItem(item: ScanItem): Promise<void> {
    // A scan stopped by a newer one has no worker: an item added to it would wait forever. It is
    // recorded as skipped, so the view says the second run did not run instead of saying nothing.
    if ((await this.run(item.scanId))?.status === 'stopped') {
      await insert<ScanItem>(this.db, SCAN_COLLECTIONS.items, { ...item, status: 'skipped', error: 'its scan was stopped before it could run' });
      return;
    }
    await insert<ScanItem>(this.db, SCAN_COLLECTIONS.items, item);
    // A scan another worker just marked done takes the new item; a stopped day (a newer scan started) stays stopped.
    await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId: item.scanId, status: 'done' }, { status: 'running', finishedAt: null, reopenedAt: item.createdAt });
  }

  async updateItems(filter: Partial<ScanItem>, fields: Partial<ScanItem>): Promise<void> {
    await update<ScanItem>(this.db, SCAN_COLLECTIONS.items, filter, fields, { multi: true });
  }

  items(scanId: string): Promise<ScanItem[]> {
    return find<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId }, { sort: { order: 1 } });
  }

  /**
   * The newest scan day of a page before `scanId` that was judged good (see judgedGood), within the
   * last LAST_GOOD_LOOKBACK_DAYS finished days. Null when none is. The lookback reaches past a paused
   * stretch after a Lighthouse update (3 days) with room to spare. Uses the { url, strategy,
   * finishedAt } index for the page, then sorts its few days.
   */
  async lastGoodDay(url: string, strategy: Strategy, scanId: string): Promise<string | null> {
    const days = await find<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { url, strategy, scanId: { $lt: scanId }, kind: 'scan', status: 'done' },
      { sort: { scanId: -1 }, limit: LAST_GOOD_LOOKBACK_DAYS, projection: { scanId: 1, baseline: 1, lighthouseVersion: 1, drop: 1, confirmed: 1 } },
    );
    return days.find((day) => judgedGood(day))?.scanId ?? null;
  }

  /** The finished daily items of a page before `scanId`, newest first: the baseline's days. */
  history(url: string, strategy: Strategy, scanId: string, limit: number): Promise<ScanItem[]> {
    return find<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      { url, strategy, scanId: { $lt: scanId }, kind: 'scan', status: 'done' },
      // Newest scan day first. Finish time can differ from day order when scans overlap at midnight.
      { sort: { scanId: -1 }, limit },
    );
  }

  /**
   * Marks the scan done once all its daily items exist and none is queued or running.
   * `done` and `failed` count daily items only; confirmations are extra runs.
   */
  async finishRunIfDone(scanId: string, now: Date): Promise<void> {
    const run = await this.run(scanId);
    if (!run || run.status !== 'running') return;
    const openItems = () => count<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, status: { $in: ['queued', 'running'] } });
    if ((await openItems()) > 0) return;
    // The scan is created before its items are inserted: until they are all there it is not done.
    if ((await count<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, kind: 'scan' })) < run.total) return;
    const [done, failed] = await Promise.all([
      count<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, kind: 'scan', status: 'done' }),
      count<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, kind: 'scan', status: 'failed' }),
    ]);
    const finished = await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId, status: 'running' }, { status: 'done', finishedAt: now, done, failed });
    // The first finish only, and only when this call finished it: a run another process stopped or finished
    // meanwhile (the update above matched nothing) did not finish here. The late-scan alert reads it.
    if (finished.matchedCount === 1) {
      await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId, firstFinishedAt: null } as Filter<ScanRun>, { firstFinishedAt: now });
    }
    // A confirmation queued while this ran keeps the scan going.
    if ((await openItems()) > 0) await update<ScanRun>(this.db, SCAN_COLLECTIONS.runs, { scanId, status: 'done' }, { status: 'running', finishedAt: null, reopenedAt: now });
  }

  openIssue(url: string, strategy: Strategy): Promise<PerfIssue | null> {
    return findOne<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { url, strategy, state: 'open' });
  }

  openIssues(): Promise<PerfIssue[]> {
    return find<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { state: 'open' }, { projection: { url: 1, strategy: 1, issueNumber: 1, issueUrl: 1 } });
  }

  /**
   * The issues that were open on the IST day `date`: opened by that day's scan or before, and not
   * closed before that day began. One closed later that day still shows, as the day's view had it.
   * With `closedAt`, so a caller can narrow it to the day's own scan.
   */
  issuesOnDay(date: string): Promise<PerfIssue[]> {
    const dayStart = new Date(`${date}T00:00:00+05:30`);
    return find<PerfIssue>(
      this.db,
      SCAN_COLLECTIONS.issues,
      { openScanId: { $lte: date }, $or: [{ closedAt: null }, { closedAt: { $gte: dayStart } }] },
      // Oldest first: a page with an issue closed that day and a new one opened that day shows the new
      // one, which buildResults keeps as the last of the two (code review 1, #6).
      { projection: { url: 1, strategy: 1, issueNumber: 1, issueUrl: 1, closedAt: 1 }, sort: { openedAt: 1, _id: 1 } },
    );
  }

  async addIssue(issue: PerfIssue): Promise<void> {
    // Keyed on the GitHub issue: a retry after a lost reply finds the first record instead of adding a second.
    const { url, strategy, issueNumber, ...rest } = issue;
    await atomicUpsert<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { url, strategy, issueNumber }, rest);
  }

  async updateIssue(issue: PerfIssue, fields: Partial<PerfIssue>): Promise<void> {
    await update<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { _id: issue._id }, fields);
  }

  /**
   * Finished daily items saved before Lighthouse versions were stored, in id order, after `after`:
   * the caller pages with the last id it saw, so an item it passed over is not served again.
   */
  itemsWithoutVersion(limit: number, after?: ObjectId): Promise<ScanItem[]> {
    return find<ScanItem>(
      this.db,
      SCAN_COLLECTIONS.items,
      {
        kind: 'scan',
        status: 'done',
        reportId: { $ne: null },
        lighthouseVersion: { $exists: false },
        ...(after ? { _id: { $gt: after } } : {}),
      },
      { sort: { _id: 1 }, limit, projection: { _id: 1, reportId: 1 } },
    );
  }

  /** Fills an item's version once; null marks it looked up but not known. Update only, never over a stored value. */
  async setItemVersion(id: ObjectId, version: string | null): Promise<void> {
    await update<ScanItem>(this.db, SCAN_COLLECTIONS.items, { _id: id, lighthouseVersion: { $exists: false } }, { lighthouseVersion: version });
  }

  /**
   * Open issues whose frozen baseline was saved before versions were stored: no version field at
   * all. A baseline saved as null is final and not picked up: the new code built it for a day PSI
   * named no version for, from days of every version, so no single version may be written on it
   * later (that would compare its mixed-version score with one version's days).
   */
  issuesWithoutVersion(): Promise<PerfIssue[]> {
    return find<PerfIssue>(this.db, SCAN_COLLECTIONS.issues, { state: 'open', 'baseline.lighthouseVersion': { $exists: false } } as Filter<PerfIssue>);
  }

  /** Fills an open issue's baseline version once. Update only, never over a stored value (null included). */
  async setIssueVersion(id: ObjectId, version: string | null): Promise<void> {
    await update<PerfIssue>(
      this.db,
      SCAN_COLLECTIONS.issues,
      { _id: id, 'baseline.lighthouseVersion': { $exists: false } } as Filter<PerfIssue>,
      { 'baseline.lighthouseVersion': version } as Partial<PerfIssue>,
    );
  }

  /**
   * The Lighthouse version of a page's daily item on a scan day: the version; null when there is no
   * such item or its version is known not to be known; undefined when the item has not been filled
   * yet (no version field), so the caller can wait for the fill instead of taking "not known".
   */
  async scanItemVersion(scanId: string, url: string, strategy: Strategy): Promise<string | null | undefined> {
    const item = await findOne<ScanItem>(this.db, SCAN_COLLECTIONS.items, { scanId, url, strategy, kind: 'scan' }, { projection: { lighthouseVersion: 1 } });
    if (!item) return null;
    return item.lighthouseVersion === undefined ? undefined : item.lighthouseVersion;
  }
}
