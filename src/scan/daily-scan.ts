/**
 * The daily scan inside the server (#20). A tick once a minute starts the day's
 * scan when it is due and hands work to one worker; the tick itself only queues
 * and returns. The worker takes one item at a time with a lease, measures it
 * like a UI report (10 runs, median), and runs the drop check and issue flow.
 */
import { randomBytes } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import type { ReportStore } from '../report-store.js';
import { runReport } from '../runner.js';
import type { AggregatedReport, Strategy } from '../types.js';
import { verdictWord } from '../verdict.js';
import { DEFAULT_CHANGES, DROP_LABEL, GitHubError, type ChangesRepo, type IssueClient } from './github.js';
import {
  BASELINE_DAYS,
  baselineOf,
  dropKind,
  frozenBaseline,
  isDrop,
  isRecovered,
  issueBody,
  issueTitle,
  issueTitlePrefix,
  istDate,
  istTime,
  nextDay,
  previousDay,
  RECOVERY_DAYS,
  recoveryComment,
  recoveryCommentByVerdict,
  recoveryCommentWithoutTable,
  reportLink,
  sameVersion,
  STALL_AFTER_HOURS,
  stallBody,
  stallDeadline,
  stallDue,
  stallEndComment,
  stallTitle,
  stallTitlePrefix,
  scoreComparable,
  versionChangeComment,
  type ChangesWindow,
  type ItemMetrics,
} from './rules.js';
import type { PageGroup, ScanItem, ScanRun, ScanSettings, ScanStore } from './scan-store.js';
import { addDays, DIGEST_LABEL, DIGEST_SETTLE_MS, digestBody, digestDays, digestTitle, digestWeek, weekMonday, type DigestIssue } from './digest.js';
import { DEFAULT_PSI_DAILY_QUOTA } from '../psi-calls.js';

export const TICK_MS = 60 * 1000;
export const LEASE_MS = 10 * 60 * 1000;
export const MAX_TRIES = 2;
/** How long a scan's creator has to insert its items before a tick adds any that are missing. */
export const REPAIR_AFTER_MS = 10 * 60 * 1000;
/** Confirmations are claimed after every daily item. */
const CONFIRM_ORDER = 100_000;
/** Fill passes in a row a report may fail to load in before its day is filled as of unknown version. */
export const MAX_READ_TRIES = 5;

export interface ScanLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface DailyScanOptions {
  store: ScanStore;
  /** Where each scan report is saved, like a UI report. */
  reports: ReportStore;
  /** Null when the issue flow is off: GITHUB_ISSUES_TOKEN is not set, or GITHUB_ISSUES_REPO is malformed. */
  issues: IssueClient | null;
  /**
   * Why the issue flow is off, said where it shows (the log, the Settings panel). Missing: the token is not
   * set, the usual reason. The server passes the real one when GITHUB_ISSUES_REPO is malformed, so a bad
   * repo is never reported as a missing token.
   */
  issuesOffReason?: string;
  /** The UI's address, for report links in issues. */
  publicUrl: string;
  log: ScanLog;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Called once for each HTTP request sent to PSI (item 7: the server's daily count). */
  onPsiCall?: () => void;
  /** The daily PSI quota the weekly digest names (PSI_DAILY_QUOTA). Defaults to DEFAULT_PSI_DAILY_QUOTA. */
  psiDailyQuota?: number;
  /** This process's lease token. */
  owner?: string;
  /** Hours after the scan time by which the scan should be done; past them a late scan opens an alert issue. Default STALL_AFTER_HOURS. */
  stallAfterHours?: number;
}

/** How long a claim to open a late-scan alert holds before another tick may take it over. */
const ALERT_CLAIM_MS = 10 * 60 * 1000;
/** The label of a late-scan alert issue. */
export const STALL_LABEL = 'scan-stalled';

export interface MeasureResult {
  reportId: string;
  metrics: ItemMetrics;
}

/** The numbers a scan item keeps from a saved report. */
export function metricsOf(report: AggregatedReport): ItemMetrics {
  const value = (key: 'lcp' | 'tbt' | 'cls' | 'fcp' | 'speedIndex') => report.headline.metrics[key] ?? null;
  return {
    score: report.headline.score,
    scoreMin: report.score.min,
    scoreMax: report.score.max,
    lcp: value('lcp'),
    tbt: value('tbt'),
    cls: value('cls'),
    fcp: value('fcp'),
    speedIndex: value('speedIndex'),
    verdict: verdictWord(report.targets?.gaps ?? []),
    lighthouseVersion: reportVersion(report),
  };
}

/**
 * The Lighthouse version a day is filed under: the median run's, the run the day's headline
 * score describes. Not the report's own `lighthouseVersion`, which is the first run's: during a
 * PSI rollout the 10 runs can land on two versions, and the first run's would file the day under
 * a version its score did not come from. Older reports with no median-run version fall back to it.
 */
export function reportVersion(report: Pick<AggregatedReport, 'lighthouseVersion'> & { environment?: { lighthouseVersion?: string } }): string | null {
  return knownVersion(report.environment?.lighthouseVersion) ?? knownVersion(report.lighthouseVersion);
}

/** A report's Lighthouse version, or null when PSI did not say ("unknown"). */
export function knownVersion(version: string | null | undefined): string | null {
  return version && version !== 'unknown' ? version : null;
}

export class DailyScan {
  readonly owner: string;
  private readonly now: () => Date;
  private working: Promise<void> | null = null;
  /** The day the "no page is on" warning was last logged, so a tick a minute does not repeat it. */
  private noPagesLogged: string | null = null;
  /** The day a late scan was last logged with the issue flow off, so a tick a minute does not repeat it. */
  private stallLogged: string | null = null;
  /** The Monday whose due digest was logged as not opening (flow off), so it logs once a week. */
  private digestLogged: string | null = null;
  /** The IST day the "alerts left open, flow off" line was logged, so it logs once a day. */
  private openAlertsLogged: string | null = null;
  /** The IST day a failed lookup of each stale alert was last logged, so it logs once a day, not every 10 minutes. */
  private staleLookupLogged = new Map<string, string>();
  /** A late-scan check or digest check still running (GitHub can be slow): a tick that finds one skips its own. */
  private checking = false;
  private timer: NodeJS.Timeout | null = null;
  /**
   * The first version fill pass after start (see fillVersions), which record() waits for. Later
   * passes (retries, the daily pass) are not waited for: a day they have not reached yet only
   * pauses the 10 point rule (see baselineOf), so a slow or failing retry never holds up a save.
   * Resolved when start() was not called, as in tests.
   */
  private firstFill: Promise<void> = Promise.resolve();
  /** The latest fill pass, settled either way: what a pass already running hands back (see startFill). */
  private lastFill: Promise<void> = Promise.resolve();
  /** True from start() until a fill pass succeeds; a tick starts a failed one again (see startFill). */
  private fillPending = false;
  private filling = false;
  /** The India day of the last fill pass that succeeded: a new day runs one more pass (see tick). */
  private fillDay: string | null = null;
  /** Passes in a row each report failed to load in, so one that keeps failing is given up on (see fillVersions). */
  private readonly readFailures = new Map<string, number>();
  /** The last fill warning logged, so a retry a minute does not repeat it. */
  private fillWarned: string | null = null;

  constructor(private readonly options: DailyScanOptions) {
    this.owner = options.owner ?? `${process.pid}-${randomBytes(4).toString('hex')}`;
    this.now = options.now ?? (() => new Date());
  }

  get issuesOn(): boolean {
    return this.options.issues !== null;
  }

  get issuesRepo(): string | null {
    return this.options.issues?.repo ?? null;
  }

  /** Why the issue flow is off, in words; null while it is on. */
  get issuesOffReason(): string | null {
    if (this.options.issues) return null;
    return this.options.issuesOffReason ?? 'GITHUB_ISSUES_TOKEN is not set';
  }

  get store(): ScanStore {
    return this.options.store;
  }

  /** The scan's clock, which the routes share. */
  time(): Date {
    return this.now();
  }

  /** Fills versions, then ticks now and once a minute. The timer does not keep the process alive. */
  start(): void {
    // Started first, and record() waits for this first pass: no day is judged against history it has not reached.
    this.fillPending = true;
    this.firstFill = this.startFill();
    const tick = () =>
      void this.tick().catch((error) => this.options.log.warn(`daily scan tick failed: ${messageOf(error)}`));
    tick();
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
  }

  /**
   * Runs a fill pass unless one is running, and returns it (settled either way). A failed pass
   * stays pending, and the next tick starts it again, so a dropped connection at start does not
   * leave history unfilled until the next restart. Meanwhile unfilled days do not count toward a
   * known version's score baseline (see baselineOf): the 10 point rule is paused, never compared
   * across versions.
   */
  private startFill(): Promise<void> {
    if (this.filling) return this.lastFill;
    this.filling = true;
    this.lastFill = this.fillVersions().then(
      () => {
        this.fillPending = false;
        this.fillDay = istDate(this.now());
      },
      (error) => {
        // Tried every minute: the same failure is logged once, not 1,440 times a day.
        const message = `daily scan: could not fill Lighthouse versions, trying again next minute: ${messageOf(error)}`;
        if (message !== this.fillWarned) this.options.log.warn(message);
        this.fillWarned = message;
      },
    ).finally(() => {
      this.filling = false;
    });
    return this.lastFill;
  }

  /**
   * Fills the Lighthouse version of days and open issues saved without one, from their saved
   * reports. Without it those days would not count toward a known version's score baseline, and
   * the 10 point rule would stay paused on every page. Runs at start (record() waits for that
   * first pass), again on each failure, and once a day after (for days a process on older code
   * saved meanwhile). A filled record is skipped next time, so a restart resumes. Update only.
   *
   * Null is written when the report is gone, names no version, or can never be read: the error is
   * one no retry fixes (see isPermanentReadError), or the report failed in MAX_READ_TRIES passes
   * in a row. A report that cannot be read for now (a dropped connection) is passed over in this
   * pass, leaving that day unfilled: written as null, it would be "unknown" for good. One such
   * report does not hold up the rest, and the pass then fails so the next tick tries again.
   *
   * An open issue saved before versions were stored (no version field on its baseline) whose
   * baseline report gives no version takes the version of the day it opened on. An issue the new
   * code saved with a null version is never filled: its baseline mixes every version's days.
   */
  async fillVersions(): Promise<number> {
    const { store, log } = this.options;
    let filled = 0;
    let unread = 0;
    let unreadable = 0;
    /** The version to write, or undefined to leave the record unfilled and try it again on the next pass. */
    const versionOf = async (reportId: string | null | undefined): Promise<string | null | undefined> => {
      if (!reportId) return null;
      try {
        const report = await this.options.reports.loadReport(reportId);
        this.readFailures.delete(reportId);
        return report ? reportVersion(report) : null;
      } catch (error) {
        const failures = (this.readFailures.get(reportId) ?? 0) + 1;
        this.readFailures.set(reportId, failures);
        // An error no retry fixes, or one that has kept failing for MAX_READ_TRIES passes: give up on it.
        if (isPermanentReadError(error) || failures >= MAX_READ_TRIES) {
          this.readFailures.delete(reportId);
          unreadable++;
          return null;
        }
        unread++;
        return undefined;
      }
    };
    // Paged by id, so an item passed over is not read again in this pass.
    let after: ObjectId | undefined;
    for (;;) {
      const items = await store.itemsWithoutVersion(200, after);
      if (items.length === 0) break;
      for (const item of items) {
        after = item._id!;
        const version = await versionOf(item.reportId);
        if (version === undefined) continue;
        await store.setItemVersion(item._id!, version);
        filled++;
      }
    }
    // Open issues whose baseline was saved before versions were stored (no version field); each is filled once.
    for (const issue of await store.issuesWithoutVersion()) {
      let version = await versionOf(issue.baseline.reportId);
      if (version === undefined) continue;
      if (version === null) {
        const openDay = await store.scanItemVersion(issue.openScanId, issue.url, issue.strategy);
        // The day it opened on is not filled yet (its report failed to load in this pass): its version may well be
        // known on the next pass, so leave the issue unfilled rather than writing "not known" for good, and fail
        // this pass so the next tick tries again. Written as null, the issue would be judged "unknown" meanwhile.
        if (openDay === undefined) {
          unread++;
          continue;
        }
        version = openDay;
      }
      // Null when neither its report nor its opening day names a version: final, as for a day.
      await store.setIssueVersion(issue._id!, version);
      filled++;
    }
    if (filled > 0) log.info(`daily scan: filled the Lighthouse version of ${filled} saved days and issues`);
    if (unreadable > 0) {
      // Logged, because these days now count as of unknown version for good: they pause the 10 point rule, never compare.
      log.warn(
        `daily scan: ${unreadable} saved report${unreadable === 1 ? '' : 's'} could not be read (corrupt, a bad id, or failing ${MAX_READ_TRIES} times in a row), so ${unreadable === 1 ? 'its day is' : 'their days are'} filled as of unknown Lighthouse version`,
      );
    }
    if (unread > 0) throw new Error(`${unread} saved report${unread === 1 ? '' : 's'} could not be read`);
    return filled;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Starts today's scan when it is due, returns expired leases to the queue, and wakes the worker. */
  async tick(): Promise<void> {
    const now = this.now();
    // A failed pass again, and one pass a day after a success: a process still on older code (a deploy) can save
    // days without a version after this one's fill. Neither pass is waited for (see firstFill).
    if (this.fillPending || (this.fillDay !== null && this.fillDay !== istDate(now))) void this.startFill();
    const settings = await this.options.store.settings();
    const today = await this.options.store.run(istDate(now));
    // A day whose scan had no items is not scanned yet: it starts again once a page is on.
    const free = !today || (today.total === 0 && today.status !== 'running');
    if (settings.enabled && istTime(now) >= settings.timeIst && free) {
      await this.createScan('schedule', 'scheduler');
    }
    const scanId = await this.options.store.activeScanId(istDate(this.now()));
    if (scanId) {
      // The scan the worker serves, whatever its day: one created near midnight is repaired too.
      const active = await this.options.store.run(scanId);
      if (active?.status === 'running') {
        // Caught here, so lease expiry and the wake-up below still run every minute.
        await this.repairScan(active, now).catch((error) => this.options.log.warn(`daily scan ${scanId}: repair failed: ${messageOf(error)}`));
      }
      await this.options.store.expireLeases(scanId, now, MAX_TRIES);
    }
    // The worker first: the late-scan check and the digest talk to GitHub, which must never delay the scan (PR #25
    // review; item 8 code review #2).
    this.wake();
    // One check at a time: the timer starts a tick each minute, also while the last one still waits on GitHub.
    if (this.checking) return;
    this.checking = true;
    try {
      // Caught here too: a GitHub or store error in the alert or the digest must not fail the tick.
      await this.checkStalled(now, settings).catch((error) => this.options.log.warn(`daily scan: late-scan check failed: ${messageOf(error)}`));
      await this.checkDigest(now, settings).catch((error) => this.options.log.warn(`daily scan: weekly digest failed: ${messageOf(error)}`));
    } finally {
      this.checking = false;
    }
  }

  /**
   * The weekly digest (item 8). Last week's digest issue closes as soon as this week's is open; a failed close is tried
   * again every 10 minutes. It opens this week's digest once Monday's scan is done, or once Monday's late-scan deadline
   * has passed without it, with the scan on, or off for a week whose Monday was scanned. A server down on Monday
   * opens it when it is back, that week; an open that failed is tried again until the next Monday's scan time. A week
   * the scan was switched on after Monday's scan time, with no Monday scan, has none. One a week: the week's record is claimed before GitHub is called, and kept when an open fails.
   */
  private async checkDigest(now: Date, settings: Pick<ScanSettings, 'enabled' | 'timeIst' | 'strategies' | 'enabledAt'>): Promise<void> {
    const { store, issues, log } = this.options;
    // The week whose digest is due: this Monday's from its scan time on; before it, last week's, so an open of last
    // week's that failed late on Sunday is tried again until then, not marked skipped at midnight (code review 19 Dec #2).
    const thisMonday = weekMonday(now);
    const beforeScan = now.getTime() < stallDeadline(thisMonday, settings.timeIst, 0).getTime();
    const monday = beforeScan ? addDays(thisMonday, -7) : thisMonday;
    if (issues) await this.closeOldDigests(issues, now, monday);
    const scanTime = stallDeadline(monday, settings.timeIst, 0).getTime();
    // The week's record first: once its digest is open, closed or skipped, the week's later ticks stop here, without
    // reading the run and its progress every minute (code review 19 Dec #1).
    const record = await store.digest(monday);
    if (record && record.state !== 'opening') return;
    // Before this Monday's scan time, only a failed open of last week's is tried again: none opens afresh then.
    if (beforeScan && !record) return;
    // Due with the issue flow off, and said once already: nothing more this week.
    if (!issues && this.digestLogged === monday) return;
    const run = await store.run(monday);
    // A week whose Monday was scanned, or whose digest was already claimed, keeps its digest whatever the switch did
    // since (code review #6; second review #2: off and on again moves enabledAt past Monday's scan time).
    const switchedOnLate = Boolean(settings.enabledAt && new Date(settings.enabledAt).getTime() > scanTime);
    const started = (run !== null && run.total > 0) || ((switchedOnLate || !settings.enabled) && record !== null);
    // Switched on after Monday's scan time with no Monday scan: its first digest is next Monday's, not one opened at
    // once over days the scan was off. Switched off: a week with no Monday scan has no digest.
    if (!started && (switchedOnLate || !settings.enabled)) return;
    // Finished, and settled (code review #3): no second run of Monday still waiting, and done for a while, as
    // a second run queued as it finished, or a Retry, reopens it at once.
    const finished =
      run !== null &&
      run.total > 0 &&
      run.status !== 'running' &&
      run.finishedAt !== null &&
      now.getTime() >= new Date(run.finishedAt).getTime() + DIGEST_SETTLE_MS &&
      (await store.progress(monday)).secondRuns === 0;
    // Not finished: wait for Monday's late-scan deadline, the same one the late-scan alert uses, from the scan's own
    // start when that is later than its scan time (item 8 code review #4).
    const hours = this.options.stallAfterHours ?? STALL_AFTER_HOURS;
    const startedAt = run && run.total > 0 ? new Date(run.startedAt).getTime() : scanTime;
    if (!finished && now.getTime() < Math.max(scanTime, startedAt) + hours * 3600 * 1000) return;
    if (!issues) {
      if (this.digestLogged !== monday) {
        this.digestLogged = monday;
        log.info(`daily scan: the weekly digest for ${digestDays(monday).from} to ${monday} is due; the perf issue flow is off (${this.issuesOffReason}), so no digest opens`);
      }
      return;
    }
    const claim = await store.claimDigest(monday, digestWeek(monday), now, ALERT_CLAIM_MS);
    if (!claim) return;
    // Retaken: an earlier try may have opened the digest on GitHub but lost the reply, or failed to record it. Look for
    // it by its title before opening another (item 8 code review #1, as the late-scan alert does).
    if (claim === 'retaken' && issues.findOpen) {
      let found: { number: number; url: string } | null;
      try {
        found = await this.findDigest(issues, monday, new Date(scanTime));
      } catch (error) {
        log.warn(`daily scan: could not look for an earlier weekly digest for ${monday}: ${messageOf(error)}`);
        return;
      }
      if (found) {
        // Opened when its body was built, not now: next week's digest counts perf issues from this time (second review
        // #3). The latest try's time, as each try looks for an earlier try's issue before it opens one; not the first
        // claim's, which listed the issues in between in both digests (code review 19 Dec #4). The first claim's for a
        // record from before triedAt.
        const tried = record?.triedAt ?? record?.firstClaimedAt;
        const openedAt = tried ? new Date(tried) : now;
        const save = () => store.markDigestOpen(monday, found.number, found.url, openedAt);
        await save().catch(() => save());
        log.info(`daily scan: found weekly digest #${found.number} from an earlier try, and recorded it`);
        await this.closeOldDigests(issues, now, monday);
        return;
      }
    }
    let opened: { number: number; url: string; assigned?: boolean };
    try {
      // This try's time, kept before GitHub is called: its body counts perf issues up to it, so a later try that finds
      // this issue records it as the opening time (code review 19 Dec #4). Only while this tick still holds the claim:
      // a try slow enough to lose it to another opens nothing (verify review 19 Dec #5).
      if (!(await store.markDigestTried(monday, now))) return;
      const body = digestBody(await this.digestData(monday, now, settings), this.options.publicUrl);
      opened = await issues.open(digestTitle(monday), body, [DIGEST_LABEL], issues.assignee ? [issues.assignee] : []);
    } catch (error) {
      // The claim is kept, whatever the failure: GitHub may have made the issue. Once the claim ends, the retaken
      // claim looks for it first (item 8 code review #1).
      log.warn(`daily scan: could not open the weekly digest for ${monday}: ${messageOf(error)}; looking for it before trying again in 10 minutes`);
      return;
    }
    if (opened.assigned === false) log.warn(`daily scan: weekly digest #${opened.number} opened without its owner ${issues.assignee}`);
    // The issue exists on GitHub now: record it, tried twice, so a lost record does not leave a second one opening.
    const save = () => store.markDigestOpen(monday, opened.number, opened.url, now);
    try {
      await save().catch(() => save());
      log.info(`daily scan: opened weekly digest #${opened.number} for ${digestDays(monday).from} to ${monday}`);
    } catch (error) {
      log.warn(`daily scan: opened weekly digest #${opened.number} but could not record it (${messageOf(error)}); it is looked up and recorded in 10 minutes`);
      return;
    }
    // Last week's closes now that this one is open.
    await this.closeOldDigests(issues, now, monday);
  }

  /**
   * `monday`: the week whose digest is due (last week's before this Monday's scan time). Settles the digests of the
   * weeks before it still opening, whose tries ended at the next Monday's scan time (second review #4), then, once
   * `monday`'s digest is open, closes the open digests of the weeks before it. Until it opens, the one before stays
   * open. A close that fails is tried again once its 10-minute lease ends (second review #5).
   */
  private async closeOldDigests(issues: IssueClient, now: Date, monday: string): Promise<void> {
    const { store, log } = this.options;
    // The last 5 weeks only: an older one is not looked for again on every tick.
    // Without a lookup, an earlier week cannot be told apart from one GitHub made: it is left `opening` (third review #1).
    const staleWeeks = issues.findOpen ? await store.staleOpeningDigests(addDays(monday, -35), monday, now, ALERT_CLAIM_MS) : [];
    for (const stale of staleWeeks) {
      if (!(await store.claimDigest(stale.monday, stale.isoWeek, now, ALERT_CLAIM_MS))) continue;
      let found: { number: number; url: string } | null;
      try {
        found = await this.findDigest(issues, stale.monday, new Date(Date.parse(`${stale.monday}T00:00:00+05:30`)));
      } catch (error) {
        log.warn(`daily scan: could not look for the weekly digest of ${stale.monday}: ${messageOf(error)}`);
        continue;
      }
      // Tried twice, and a failure only logged: this week's digest still runs on this tick (third review #2).
      // Opened at its latest try, as in checkDigest (code review 19 Dec #4).
      const tried = stale.triedAt ?? stale.firstClaimedAt;
      const settle = found
        ? () => store.markDigestOpen(stale.monday, found.number, found.url, tried ? new Date(tried) : now)
        : () => store.markDigestSkipped(stale.monday, now);
      try {
        await settle().catch(() => settle());
      } catch (error) {
        log.warn(`daily scan: could not record the weekly digest of ${stale.monday} (${messageOf(error)}); tried again in 10 minutes`);
        continue;
      }
      if (found) {
        // Recorded open, so the close below closes it with the other earlier weeks.
        log.info(`daily scan: found the weekly digest #${found.number} of ${stale.monday} from an earlier try, and recorded it`);
      } else {
        log.warn(`daily scan: the weekly digest of ${stale.monday} never opened; that week has none`);
      }
    }
    const open = await store.openDigests();
    if (!open.some((digest) => digest.monday === monday)) return;
    for (const digest of open.filter((digest) => digest.monday < monday)) {
      if (!(await store.claimDigestClose(digest.monday, now, ALERT_CLAIM_MS))) continue;
      try {
        await issues.close(digest.issueNumber!);
        await store.markDigestClosed(digest.monday, now);
        log.info(`daily scan: closed the weekly digest #${digest.issueNumber} of ${digest.monday}`);
      } catch (error) {
        // 410: gone on GitHub (deleted, or Issues turned off), so there is nothing to close: record it closed, or it is
        // tried for good (item 8 code review #5). Not 404, which a token that lost access also gets.
        if (error instanceof GitHubError && error.status === 410) {
          const close = () => store.markDigestClosed(digest.monday, now);
          try {
            await close().catch(() => close());
            log.info(`daily scan: weekly digest #${digest.issueNumber} of ${digest.monday} is gone on GitHub (${messageOf(error)}); recorded closed`);
          } catch (closeError) {
            log.warn(`daily scan: weekly digest #${digest.issueNumber} of ${digest.monday} is gone on GitHub, but could not be recorded closed (${messageOf(closeError)})`);
          }
        } else {
          log.warn(`daily scan: could not close the weekly digest #${digest.issueNumber} of ${digest.monday}: ${messageOf(error)}`);
        }
      }
    }
  }

  /**
   * A week's digest left open on GitHub by an earlier try: by its title among the `scan-digest` issues first, so a
   * lookup over a window of weeks reads few pages (third review #1); then by its title alone, over every page, as open()
   * drops a label GitHub refuses and the digest may carry none (fourth review #1).
   */
  private async findDigest(issues: IssueClient, monday: string, since: Date): Promise<{ number: number; url: string } | null> {
    return (await issues.findOpen!(digestTitle(monday), since, DIGEST_LABEL)) ?? (await issues.findOpen!(digestTitle(monday), since));
  }

  /** What a week's digest says: read from the scan's collections, the perf issues and the PSI call count. */
  private async digestData(monday: string, now: Date, settings: Pick<ScanSettings, 'strategies'>) {
    const { store } = this.options;
    const days = digestDays(monday);
    const previous = await store.lastDigestBefore(monday);
    const lastWeek = previous && previous.monday === addDays(monday, -7) ? previous : null;
    // From last week's digest (code review #2): an issue opened or closed after it on its Monday is in this one.
    const start = lastWeek?.openedAt ? new Date(lastWeek.openedAt) : new Date(Date.parse(`${days.from}T00:00:00+05:30`));
    const [reads, pages] = await Promise.all([
      store.digestReads({ from: days.from, to: days.to, itemsFrom: days.previousFrom }, { start, end: now }),
      store.pages(),
    ]);
    const issue = (doc: DigestIssue): DigestIssue => ({ issueNumber: doc.issueNumber, issueUrl: doc.issueUrl, url: doc.url, strategy: doc.strategy, openScanId: doc.openScanId });
    const tried = new Set(reads.tried.map((item) => `${item.url} ${item.strategy}`));
    return {
      monday,
      runs: reads.runs.map((run) => ({ scanId: run.scanId, status: run.status, total: run.total })),
      items: reads.items.map((item) => ({ scanId: item.scanId, url: item.url, strategy: item.strategy, group: item.group, verdict: item.verdict ?? null })),
      // Only what the week's scans tried: not a page or a strategy added after them (code review 19 Dec #3).
      expected: pages
        .filter((page) => page.active)
        .flatMap((page) => settings.strategies.map((strategy) => ({ url: page.url, strategy, group: page.group })))
        .filter((page) => tried.has(`${page.url} ${page.strategy}`)),
      issuesSince: start,
      issuesOpened: reads.opened.map(issue),
      issuesClosed: reads.closed.map(issue),
      issuesOpen: reads.open.map(issue),
      alerts: reads.alerts.map((alert) => ({ scanId: alert.scanId, issueNumber: alert.issueNumber!, issueUrl: alert.issueUrl ?? '', state: alert.state })),
      psiCalls: reads.calls.length > 0 || reads.counted ? reads.calls.map((day) => ({ day: day._id, calls: day.calls })) : null,
      psiDailyQuota: this.options.psiDailyQuota ?? DEFAULT_PSI_DAILY_QUOTA,
      // Named only while it is last week's and open (code review #4).
      previousDigest: lastWeek?.state === 'open' ? lastWeek.issueNumber : null,
    };
  }

  /**
   * The late-scan alert (item 4). Closes the alerts of scans that have since finished, stopped, or whose day
   * passed with no scan; then, with the scan on, opens one alert issue for a day whose scan is not done by its
   * scan time plus stallAfterHours. One a day: the day's record is claimed before GitHub is called.
   */
  private async checkStalled(now: Date, settings: { enabled: boolean; timeIst: string; enabledAt?: Date | null }): Promise<void> {
    const { store, issues, log } = this.options;
    const hours = this.options.stallAfterHours ?? STALL_AFTER_HOURS;
    if (!issues && this.openAlertsLogged !== istDate(now)) {
      // The flow is off, so nothing closes the alerts opened while it was on: say so once a day (PR #25 review),
      // also with the scan switched off (item 5 code review #3). Looked up once a day, not every minute.
      this.openAlertsLogged = istDate(now);
      const open = await store.openAlerts();
      if (open.length > 0) {
        log.warn(`daily scan: ${open.length} late-scan issue(s) still open (${open.map((alert) => `#${alert.issueNumber}`).join(', ')}); the perf issue flow is off (${this.issuesOffReason}), so they do not close by themselves: close them by hand`);
      }
    }
    if (issues) {
      // First, so the close loop below closes what this finds (PR #25 follow-up).
      // Caught: an error here must not stop this minute's closes and opens (follow-up self-review #2).
      await this.settleStaleAlerts(issues, now, settings.timeIst, hours).catch((error) =>
        log.warn(`daily scan: settling late-scan alerts left opening failed: ${messageOf(error)}`),
      );
      for (const alert of await store.openAlerts()) {
        const found = await store.run(alert.scanId);
        // A run with no items (made by older code while no page was on) is no scan, as the open check counts it: its
        // empty finish must not close the alert as "finished: 0 done" (code review #1).
        const run = found && found.total > 0 ? found : null;
        // Still running: leave it open. With no scan, leave it open until the day's window has ended (its
        // deadline plus a day, as stallDue checks it), not at midnight: the deadline can fall after midnight
        // (a late scan time), and a server back after an outage can open the alert early the next morning.
        if (run?.status === 'running') continue;
        if (!run && now.getTime() < stallDeadline(alert.scanId, settings.timeIst, hours).getTime() + 24 * 3600 * 1000) continue;
        // One closer: another tick or process may be posting the comment right now (PR #25 review). A close that
        // fails keeps the lease, so it is tried again once the lease ends, not every minute.
        if (!(await store.claimAlertClose(alert.scanId, now, ALERT_CLAIM_MS))) continue;
        try {
          // Once: when the close fails, the next tick tries the close again without a second comment (code review #1).
          if (!alert.endCommentedAt) {
            await issues.comment(alert.issueNumber!, stallEndComment(alert.scanId, run));
            await store.markAlertCommented(alert.scanId, now);
          }
          await issues.close(alert.issueNumber!);
          await store.markAlertClosed(alert.scanId, now);
          log.info(`daily scan ${alert.scanId}: closed late-scan issue #${alert.issueNumber}`);
        } catch (error) {
          // 410: the issue is gone on GitHub (deleted, or Issues turned off for the repo), so there is nothing left to
          // close: close the alert, or it is tried every 10 minutes for good. Not 404, which GitHub also answers to a
          // token that lost access to the repo. GitHub's own reason goes in the log (code review #2).
          if (error instanceof GitHubError && error.status === 410) {
            // Tried twice, as the other records; a failure leaves the lease, so the next try is in 10 minutes and the
            // rest of this check goes on (code review #1).
            const close = () => store.markAlertClosed(alert.scanId, now);
            try {
              await close().catch(() => close());
              log.info(`daily scan ${alert.scanId}: late-scan issue #${alert.issueNumber} is gone on GitHub (${messageOf(error)}); alert closed`);
            } catch (closeError) {
              log.warn(`daily scan ${alert.scanId}: late-scan issue #${alert.issueNumber} is gone on GitHub, but the alert could not be closed (${messageOf(closeError)}); tried again in 10 minutes`);
            }
          } else {
            log.warn(`daily scan ${alert.scanId}: could not close late-scan issue #${alert.issueNumber}: ${messageOf(error)}`);
          }
        }
      }
    }
    if (!settings.enabled) return;
    const day = stallDue(now, settings.timeIst, hours);
    if (!day) return;
    const run = await store.run(day);
    // The scan switched on after that day was over (India time) was never going to scan it: not late (code review
    // #1). Without this, switching the scan on reports yesterday as "did not start". A day it was switched on
    // during starts its scan then, not at the scan time, so its margin counts from then: switched on at 07:30
    // with a 07:00 scan time and 3 hours, the day is late only after 10:30. A run already started by hand
    // (Run now) counts from its own start: switching the schedule on later gives it no extra time.
    if (settings.enabledAt && new Date(settings.enabledAt).getTime() >= Date.parse(`${nextDay(day)}T00:00:00+05:30`)) return;
    // A started scan has its full margin from its own start, never counted from before the scan time: moving the
    // scan time earlier starts the day's scan at once, and its deadline must not have passed already (self-review
    // #2). With no scan started, the margin counts from the scan time, or from the switch-on time if later.
    const scanTime = stallDeadline(day, settings.timeIst, 0).getTime();
    const startedAt = run && run.total > 0 ? new Date(run.startedAt).getTime() : null;
    const switchedOnAt = settings.enabledAt ? new Date(settings.enabledAt).getTime() : null;
    const from = startedAt ?? switchedOnAt ?? scanTime;
    // The day's one deadline: the late check, the "finished on time" check and the issue all use it (PR #25 review).
    const deadline = Math.max(scanTime, from) + hours * 3600 * 1000;
    if (now.getTime() < deadline) return;
    // Done or stopped (a newer scan took over) is not late. A run with no items counts as not started.
    if (run && run.total > 0 && run.status !== 'running') return;
    // Finished before its deadline and reopened after it, by Retry or a late second run: it was on time, so it is
    // not late now (code review #4). Reopened before the deadline, it is judged as any running scan, so a Retry
    // that hangs still raises an alert. A run reopened by older code (no reopenedAt) counts as reopened late.
    // Deploy day only (code review #6): a run that finished before this code was deployed has no firstFinishedAt,
    // so a Retry of it after its deadline is judged as a running scan and can open one alert, closed when it finishes.
    if (
      run?.firstFinishedAt &&
      new Date(run.firstFinishedAt).getTime() <= deadline &&
      (!run.reopenedAt || new Date(run.reopenedAt).getTime() > deadline)
    ) {
      return;
    }
    const started = run && run.total > 0 ? run : null;
    if (!issues) {
      if (this.stallLogged !== day) {
        this.stallLogged = day;
        log.warn(`daily scan ${day}: the scan is not done ${hours} hours after its scan time; the perf issue flow is off (${this.issuesOffReason}), so no alert opens`);
      }
      return;
    }
    const claim = await store.claimAlert(day, now, ALERT_CLAIM_MS);
    if (!claim) return;
    // Retaken: an earlier try may have opened the issue on GitHub but lost the reply, or failed to record it.
    // Look for it before opening another (PR #25 review).
    if (claim === 'retaken' && issues.findOpen) {
      let found: { number: number; url: string } | null;
      try {
        found = await issues.findOpen(stallTitlePrefix(day), new Date(Date.parse(`${day}T00:00:00+05:30`)));
      } catch (error) {
        // Not known whether one exists: keep the claim, and look again once it ends.
        log.warn(`daily scan ${day}: could not look for an earlier late-scan issue: ${messageOf(error)}`);
        return;
      }
      if (found) {
        const record = () => store.markAlertOpen(day, found.number, found.url, now);
        try {
          await record().catch(() => record());
          log.info(`daily scan ${day}: found late-scan issue #${found.number} from an earlier try, and recorded it`);
        } catch (error) {
          // The claim stays: once it ends, this issue is found again and recorded (item 4 code review, 15 Dec #2).
          log.warn(`daily scan ${day}: found late-scan issue #${found.number} from an earlier try but could not record it (${messageOf(error)}); it is looked up and recorded in 10 minutes`);
        }
        return;
      }
    }
    const progress = started ? await store.progress(day) : null;
    const state = {
      scanId: day,
      timeIst: settings.timeIst,
      hours,
      run:
        started && progress
          ? {
              total: started.total,
              done: progress.done,
              failed: progress.failed,
              waiting: progress.waiting,
              secondRuns: progress.secondRuns,
              trigger: started.trigger,
              startedAt: started.startedAt,
            }
          : null,
      oldestRunning: progress?.oldestRunning ? { ...progress.oldestRunning, startedAt: progress.oldestRunning.startedAt ?? null, leaseUntil: progress.oldestRunning.leaseUntil ?? null } : null,
      ...(deadline > scanTime + hours * 3600 * 1000 ? { deadline: { at: new Date(deadline), from: startedAt !== null ? ('start' as const) : ('switchOn' as const) } } : {}),
    };
    let opened: { number: number; url: string; assigned?: boolean };
    try {
      opened = await issues.open(stallTitle(state), stallBody(state, this.options.publicUrl), [STALL_LABEL], issues.assignee ? [issues.assignee] : []);
    } catch (error) {
      // The claim is kept, whatever the failure: a 5xx, no answer or a dropped connection may have made the issue,
      // so no tick opens another, and once the claim ends the retaken claim looks for it first (PR #25 review). A
      // refusal (a token without access, a rate limit) is tried again every 10 minutes too, not every minute
      // (item 5 code review #2).
      log.warn(`daily scan ${day}: could not open the late-scan issue: ${messageOf(error)}; looking for it before trying again in 10 minutes`);
      return;
    }
    if (opened.assigned === false) log.warn(`daily scan ${day}: late-scan issue #${opened.number} opened without its owner ${issues.assignee}`);
    // The issue exists on GitHub now: record it, tried twice. If both fail, the claim stays and, once it ends, the
    // retaken claim finds this issue on GitHub and records it, instead of opening a second one.
    const record = () => store.markAlertOpen(day, opened.number, opened.url, now);
    try {
      await record().catch(() => record());
      log.info(`daily scan ${day}: opened late-scan issue #${opened.number}`);
    } catch (error) {
      log.warn(`daily scan ${day}: opened late-scan issue #${opened.number} but could not record it (${messageOf(error)}); it is looked up and recorded in 10 minutes`);
    }
  }

  /**
   * Tags the reports the daily scan saved before reports were tagged at save, so the report list leaves
   * them out by default (item 5). Update only; a second run tags nothing. Null when the report store
   * cannot tag (the file store builds its list from the reports themselves).
   */
  async tagOldScanReports(by: string): Promise<{ found: number; tagged: number } | null> {
    const { reports, log } = this.options;
    if (!reports.tagScanReports) return null;
    const ids = await this.options.store.scanReportIds();
    const tagged = await reports.tagScanReports(ids);
    log.info(`daily scan: ${by} tagged ${tagged} old scan report(s) out of the report list (${ids.length} scan reports in all)`);
    return { found: ids.length, tagged };
  }

  /**
   * Alerts left `opening` past their claim whose day no longer needs one (PR #25 follow-up). GitHub may have made the
   * issue although its reply was lost, or both records failed; if the scan then finished within the claim, the open
   * check below returns before its retake, so nothing would look for that issue and it would stay open on GitHub. Each
   * such alert is retaken and looked for by title: the issue found is recorded, so the close loop closes it with its
   * comment; none found, the alert is closed with no issue. An alert whose day still needs one (its scan running, or
   * its day's window not over with no scan) is skipped: on its due day with the scan on, the open check retakes it;
   * otherwise (the scan switched off, or a run still going past its day's window) it waits here until its run ends,
   * and its issue, if GitHub made one, stays open meanwhile, as the scan is still late (follow-up self-review #4).
   */
  private async settleStaleAlerts(issues: IssueClient, now: Date, timeIst: string, hours: number): Promise<void> {
    const { store, log } = this.options;
    if (!issues.findOpen) return;
    // The last 7 days: an older one is not looked for again on every check.
    const since = istDate(new Date(now.getTime() - 7 * 24 * 3600 * 1000));
    for (const alert of await store.staleOpeningAlerts(since, now, ALERT_CLAIM_MS)) {
      const day = alert.scanId;
      const found = await store.run(day);
      // As the close loop: a run with no items is no scan.
      const run = found && found.total > 0 ? found : null;
      if (run?.status === 'running') continue;
      if (!run && now.getTime() < stallDeadline(day, timeIst, hours).getTime() + 24 * 3600 * 1000) continue;
      if ((await store.claimAlert(day, now, ALERT_CLAIM_MS)) !== 'retaken') continue;
      let issue: { number: number; url: string } | null;
      try {
        issue = await issues.findOpen(stallTitlePrefix(day), new Date(Date.parse(`${day}T00:00:00+05:30`)));
      } catch (error) {
        // Not known whether one exists: the claim holds, and it is looked for again once the claim ends. Logged once a
        // day per alert, not each time (follow-up self-review #5).
        if (this.staleLookupLogged.get(day) !== istDate(now)) {
          this.staleLookupLogged.set(day, istDate(now));
          log.warn(`daily scan ${day}: could not look for a late-scan issue left by an earlier try: ${messageOf(error)}`);
        }
        continue;
      }
      // Tried twice, as the other records; a failure only logs, and the claim brings it back in 10 minutes.
      const settle = issue ? () => store.markAlertOpen(day, issue.number, issue.url, now, true) : () => store.markAlertDropped(day, now);
      try {
        await settle().catch(() => settle());
      } catch (error) {
        log.warn(`daily scan ${day}: could not record the late-scan alert left by an earlier try (${messageOf(error)}); tried again in 10 minutes`);
        continue;
      }
      if (issue) log.info(`daily scan ${day}: found late-scan issue #${issue.number} left by an earlier try, and recorded it, so it closes`);
      else log.info(`daily scan ${day}: a late-scan alert that never opened is no longer needed; closed with no issue`);
    }
  }

  /** "Run now": today's scan, unless one already ran today. */
  async runNow(by: string): Promise<{ started: boolean; scanId: string; items: number; reason?: 'NO_PAGES' }> {
    const result = await this.createScan('manual', by);
    if (result.started) this.wake();
    return result;
  }

  /**
   * "Retry": today's failed or unfinished items go back in today's scan, with fresh tries.
   * Pages that already have today's result are not measured again, so each page still has
   * one result a day. Refused while the scan is running, or when nothing needs a retry.
   */
  async retryToday(by: string): Promise<{ scanId: string; items: number; refused?: 'NO_SCAN_TODAY' | 'SCAN_RUNNING' | 'NOTHING_TO_RETRY' }> {
    const now = this.now();
    const scanId = istDate(now);
    const run = await this.options.store.run(scanId);
    if (!run) return { scanId, items: 0, refused: 'NO_SCAN_TODAY' };
    if (run.status === 'running') return { scanId, items: 0, refused: 'SCAN_RUNNING' };
    const items = await this.options.store.retryItems(scanId, now);
    if (items === 0) {
      // Another Retry (or a confirmation run) reopened the scan meanwhile: it is running, not complete.
      const after = await this.options.store.run(scanId);
      return { scanId, items, refused: after?.status === 'running' ? 'SCAN_RUNNING' : 'NOTHING_TO_RETRY' };
    }
    this.options.log.info(`daily scan ${scanId}: ${by} put ${items} failed or unfinished item(s) back in the queue`);
    this.wake();
    return { scanId, items };
  }

  /** The day's items: one per active page and strategy, mobile first. */
  private async plannedItems(scanId: string, now: Date): Promise<ScanItem[]> {
    const settings = await this.options.store.settings();
    const pages = (await this.options.store.pages()).filter((page) => page.active);
    // Mobile first: every page's mobile item comes before any desktop item.
    const strategies: Strategy[] = (['mobile', 'desktop'] as const).filter((strategy) => settings.strategies.includes(strategy));
    return strategies.flatMap((strategy, s) => pages.map((page, p) => newItem(scanId, page.url, page.group, strategy, 'scan', s * 1000 + p, now)));
  }

  /**
   * A scan created but cut off before all its items were inserted (a restart, a dropped
   * connection) would stay "running" all day with Run now refused. Once the creator has had
   * REPAIR_AFTER_MS to finish, one tick (claimed on the scan document) adds the missing items
   * (add-only) and fixes the total.
   */
  private async repairScan(run: ScanRun, now: Date): Promise<void> {
    if (now.getTime() - new Date(run.startedAt).getTime() < REPAIR_AFTER_MS) return;
    const existing = (await this.options.store.items(run.scanId)).filter((item) => item.kind === 'scan');
    if (existing.length >= run.total) return;
    // Only one process repairs a scan, once.
    if (!(await this.options.store.claimRepair(run.scanId, now, REPAIR_AFTER_MS))) return;
    try {
      const have = new Set(existing.map((item) => `${item.url} ${item.strategy}`));
      const missing = (await this.plannedItems(run.scanId, now)).filter((item) => !have.has(`${item.url} ${item.strategy}`));
      await this.options.store.addItems(run.scanId, missing, existing.length + missing.length);
      this.options.log.warn(`daily scan ${run.scanId}: ${missing.length} item(s) were missing after the scan started; added them`);
    } catch (error) {
      // Give the claim back: without it no later tick could repair the scan, and it would stay running all day.
      // If this fails too, the claim's lease runs out and a later tick repairs it anyway.
      await this.options.store.releaseRepair(run.scanId).catch((releaseError) =>
        this.options.log.warn(`daily scan ${run.scanId}: could not give back the repair claim (${messageOf(releaseError)}); it expires in 10 minutes`),
      );
      throw error;
    }
  }

  private async createScan(trigger: ScanRun['trigger'], by: string): Promise<{ started: boolean; scanId: string; items: number; reason?: 'NO_PAGES' }> {
    const now = this.now();
    const scanId = istDate(now);
    const items = await this.plannedItems(scanId, now);
    // No page is on: starting would use up the day on an empty scan. The scheduler tries again next tick.
    if (items.length === 0) {
      if (this.noPagesLogged !== scanId) {
        this.noPagesLogged = scanId;
        this.options.log.warn(`daily scan ${scanId}: not started (${trigger}), because no page is on`);
      }
      return { started: false, scanId, items: 0, reason: 'NO_PAGES' };
    }
    const started = await this.options.store.createScan(scanId, items, trigger, by, now);
    if (started) this.options.log.info(`daily scan ${scanId} started (${trigger}): ${items.length} items`);
    return { started, scanId, items: items.length };
  }

  /** Starts the worker unless it is already running. */
  wake(): void {
    this.working ??= this.drain()
      .catch((error) => this.options.log.warn(`daily scan worker stopped: ${messageOf(error)}`))
      .finally(() => {
        this.working = null;
      });
  }

  /** Works through the active scan's queue, one item at a time, until it is empty. */
  async drain(): Promise<void> {
    for (;;) {
      const scanId = await this.options.store.activeScanId(istDate(this.now()));
      if (!scanId) return;
      const item = await this.options.store.claim(scanId, this.owner, this.now(), LEASE_MS);
      if (!item) {
        await this.options.store.finishRunIfDone(scanId, this.now());
        return;
      }
      await this.work(item);
      await this.options.store.finishRunIfDone(scanId, this.now());
    }
  }

  private async work(item: ScanItem): Promise<void> {
    let measured: MeasureResult;
    // A slow PSI day can run past the lease: renew it while this worker is still measuring.
    const renew = setInterval(
      () => void this.options.store.renewLease(item, this.owner, this.now(), LEASE_MS).catch(() => undefined),
      LEASE_MS / 3,
    );
    renew.unref();
    // The lease is renewed until the result is saved, not only while measuring: saving reads the history and
    // may ask GitHub first, and a lease that ran out there would throw away a finished 10-run measurement.
    try {
      try {
        measured = await this.measure(item);
      } catch (error) {
        this.options.log.warn(`daily scan ${item.scanId}: ${item.url} (${item.strategy}) try ${item.tries} failed: ${messageOf(error)}`);
        // A page that returned 404 or could not be reached would fail the same way again: no second try.
        const final = messageOf(error).startsWith('Stopped after the first run');
        await this.options.store.failItem(item, this.owner, messageOf(error), final ? item.tries : MAX_TRIES, this.now());
        return;
      }
      try {
        await this.record(item, measured);
      } catch (error) {
        // Logged, not thrown: one failed write must not stop the worker for the rest of the scan. Before the
        // result is saved, the item's lease runs out and it is measured again; after, only this item's
        // follow-up (second run, issue, recovery count) is lost, and the log says which.
        this.options.log.warn(`daily scan ${item.scanId}: ${item.url} (${item.strategy}) could not be recorded: ${messageOf(error)}`);
      }
    } finally {
      clearInterval(renew);
    }
  }

  private lostLease(item: ScanItem, reportId: string): void {
    this.options.log.warn(
      `daily scan ${item.scanId}: ${item.url} (${item.strategy}) lost its lease before it finished; its result is not recorded (report ${reportId} is saved)`,
    );
  }

  /** One runReport, saved like a UI report. */
  async measure(item: Pick<ScanItem, 'url' | 'strategy'>): Promise<MeasureResult> {
    const settings = await this.options.store.settings();
    const result = await runReport({
      url: item.url,
      strategy: item.strategy,
      runs: settings.runs,
      store: this.options.reports,
      fetchImpl: this.options.fetchImpl,
      sleepImpl: this.options.sleepImpl,
      // Kept out of the report list by default: the scan view links each one.
      source: 'scan',
      onPsiCall: this.options.onPsiCall,
    });
    // A page that returned 404 or could not be reached is measured once and stops: its numbers describe
    // an error page, so they must not enter the baseline or open a speed-drop issue.
    const stopped = result.warnings.find((warning) => warning.startsWith('Stopped after the first run'));
    if (stopped) throw new Error(stopped);
    // An unsaved report has nothing to link to: try the item again.
    if (!result.saved) throw new Error(result.warnings.find((warning) => warning.startsWith('Measured, but')) ?? 'the report was not saved');
    return { reportId: result.report.reportId, metrics: metricsOf(result.report) };
  }

  /** Stores a measured item, then runs the drop check and the issue flow. */
  async record(item: ScanItem, { reportId, metrics }: MeasureResult): Promise<void> {
    const { store } = this.options;
    // History saved before versions were stored must have its versions before a day is compared with it. Only the
    // first fill pass is waited for: what a retry has not reached yet only pauses the 10 point rule.
    await this.firstFill;
    const now = this.now();

    if (item.kind === 'confirm') {
      const drop = item.baseline !== null && isDrop(item.baseline, metrics);
      if (!(await store.finishItem(item, this.owner, { ...metrics, reportId, finishedAt: now, drop, delta: delta(item, metrics), error: null }))) {
        this.lostLease(item, reportId);
        return;
      }
      await store.updateItems({ scanId: item.scanId, url: item.url, strategy: item.strategy, kind: 'scan' }, { confirmed: drop });
      if (drop) await this.openIssue(item, metrics, reportId);
      return;
    }

    let open = await store.openIssue(item.url, item.strategy);
    if (open && (await this.closedOnGitHub(open))) {
      await store.updateIssue(open, { state: 'closed', closedAt: now });
      this.options.log.info(`daily scan ${item.scanId}: issue #${open.issueNumber} for ${item.url} (${item.strategy}) was closed on GitHub; it no longer holds the page`);
      open = null;
    }
    const history = await store.history(item.url, item.strategy, item.scanId, BASELINE_DAYS);
    // Built for today's Lighthouse version: across a version change only the PASS to FAIL rule compares.
    const baseline = baselineOf(history.map(historyMetrics), metrics.lighthouseVersion ?? null) ?? null;
    // With an issue open, the day is compared with the baseline frozen when it opened. One of unknown version
    // never matches a known one (see frozenBaseline), so its score is not compared across versions.
    const frozen = open ? frozenBaseline(open.baseline) : null;
    const compareWith = frozen ?? baseline;
    const drop = compareWith !== null && isDrop(compareWith, metrics);
    const fields: Partial<ScanItem> = { ...metrics, reportId, finishedAt: now, baseline: compareWith, drop, error: null };
    fields.delta = compareWith === null ? null : metrics.score - compareWith.score;
    if (!(await store.finishItem(item, this.owner, fields))) {
      this.lostLease(item, reportId);
      return;
    }

    if (open && open.baseline.lighthouseVersion === undefined) {
      // The fill has not reached this issue's baseline yet (a retry is pending): its version may well be known
      // a minute from now. Judging it now as "unknown" would post a wrong comment that is never taken back, so
      // the day is not judged at all. A report that keeps failing is given up on after MAX_READ_TRIES passes.
      this.options.log.info(`daily scan ${item.scanId}: issue #${open.issueNumber} is not judged today; its baseline's Lighthouse version is not filled yet`);
    } else if (open) {
      await this.trackRecovery(open, item.scanId, isRecovered(frozen!, metrics, open.openedBy ?? null), metrics, reportId);
    } else if (drop) {
      // Single runs move a lot: confirm with one more run of the same item today.
      const confirm: ScanItem = {
        ...newItem(item.scanId, item.url, item.group, item.strategy, 'confirm', CONFIRM_ORDER + item.order, now),
        baseline: compareWith,
        scanReportId: reportId,
      };
      // One retry on a dropped connection. The driver stamps the record's id on the first try, so a first
      // try that was written after all makes the retry fail as a duplicate (11000): the run is queued once.
      await store.addItem(confirm).catch((error) => (isDuplicate(error) ? undefined : store.addItem(confirm)));
    }
  }

  /**
   * The window of website changes a drop issue points at: from the page's last good scan day to the drop day.
   * With no good day kept, it starts at the oldest baseline day (the issue says so). Null when the page has
   * no earlier finished day at all, or the store cannot be read: the issue then opens without the section,
   * rather than not at all.
   */
  private async changesWindow(item: ScanItem, changes: ChangesRepo): Promise<ChangesWindow | null> {
    const { store, log } = this.options;
    try {
      const lastGood = await store.lastGoodDay(item.url, item.strategy, item.scanId);
      if (lastGood) return { ...changes, since: lastGood, sinceIsLastGood: true, until: item.scanId };
      const oldest = (await store.history(item.url, item.strategy, item.scanId, BASELINE_DAYS)).at(-1)?.scanId;
      return oldest ? { ...changes, since: oldest, sinceIsLastGood: false, until: item.scanId } : null;
    } catch (error) {
      log.warn(`daily scan ${item.scanId}: could not find the last good day of ${item.url} (${item.strategy}): ${messageOf(error)}`);
      return null;
    }
  }

  private async openIssue(item: ScanItem, metrics: ItemMetrics, confirmReportId: string): Promise<void> {
    const { store, issues, log } = this.options;
    const label = `${item.url} (${item.strategy})`;
    if (!issues) {
      log.info(`daily scan ${item.scanId}: confirmed drop on ${label}; the perf issue flow is off (${this.issuesOffReason})`);
      return;
    }
    const baseline = item.baseline;
    if (!baseline || (await store.openIssue(item.url, item.strategy))) return;
    const scanItem = (await store.items(item.scanId)).find(
      (entry) => entry.kind === 'scan' && entry.url === item.url && entry.strategy === item.strategy,
    );
    // The title and table show the day's own run; the second run only confirmed it.
    const today = scanItem && scanItem.score !== undefined ? historyMetrics(scanItem) : metrics;
    const changes = await this.changesWindow(item, issues.changes ?? DEFAULT_CHANGES);
    const assignees = issues.assignee ? [issues.assignee] : [];
    let opened: { number: number; url: string; assigned?: boolean };
    // An open issue GitHub made for this page although its reply was lost (no answer in time, or a 5xx after the
    // write): recorded, instead of a second one (item 5 code review #1). If the lookup fails, the issue opens as before.
    const found = issues.findOpen
      ? await issues.findOpen(issueTitlePrefix(item.url, item.strategy), new Date(this.now().getTime() - 30 * 24 * 3600 * 1000)).catch((error) => {
          log.warn(`daily scan ${item.scanId}: could not look for an open issue for ${label}: ${messageOf(error)}`);
          return null;
        })
      : null;
    // The title names the page by its path only: an issue already recorded for another page (the same path on
    // another host) is that page's, not this one's (item 4 code review, 15 Dec #1).
    const taken = found && (await store.openIssues()).some((issue) => issue.issueNumber === found.number && (issue.url !== item.url || issue.strategy !== item.strategy));
    if (taken) log.info(`daily scan ${item.scanId}: open issue #${found.number} matches ${label} by title but is another page's; opening a new one`);
    const earlier = taken ? null : found;
    try {
      opened = earlier ?? await issues.open(
        issueTitle(item.url, item.strategy, baseline, today),
        issueBody({
          url: item.url,
          strategy: item.strategy,
          scanId: item.scanId,
          baseline,
          today,
          todayReportId: item.scanReportId ?? confirmReportId,
          confirmReportId,
          publicUrl: this.options.publicUrl,
          ...(changes ? { changes } : {}),
        }),
        [DROP_LABEL],
        assignees,
      );
    } catch (error) {
      // The drop still shows in the UI; the next confirmed drop tries again.
      log.warn(`daily scan ${item.scanId}: could not open the issue for ${label}: ${messageOf(error)}`);
      return;
    }
    if (opened.assigned === false) {
      log.warn(
        `daily scan ${item.scanId}: issue #${opened.number} opened without its owner ${issues.assignee}: GitHub refused the login or dropped it (check GITHUB_ISSUES_ASSIGNEE, that login's access to ${issues.repo}, and that GITHUB_ISSUES_TOKEN may assign issues there)`,
      );
    }
    const record = () =>
      store.addIssue({
        url: item.url,
        strategy: item.strategy,
        issueNumber: opened.number,
        issueUrl: opened.url,
        state: 'open',
        openedAt: this.now(),
        closedAt: null,
        openScanId: item.scanId,
        baseline,
        // Both runs: a day that turned FAIL in one run but only fell in score in the other is a score drop.
        openedBy: dropKind(baseline, [today, metrics]),
        goodDays: 0,
        lastGoodScanId: null,
      });
    try {
      // The issue exists on GitHub now: a lost record would let the next drop open a second one.
      await record().catch(() => record());
      log.info(`daily scan ${item.scanId}: ${earlier ? 'found and recorded open' : 'opened'} issue #${opened.number} for ${label}`);
    } catch (error) {
      log.warn(`daily scan ${item.scanId}: opened issue #${opened.number} for ${label} but could not record it (${messageOf(error)}); close any duplicate by hand`);
    }
  }

  /** True only when GitHub says the issue is closed. Any doubt (no client, an error) keeps it open, as before. */
  private async closedOnGitHub(open: { issueNumber: number }): Promise<boolean> {
    const { issues } = this.options;
    if (!issues?.state) return false;
    try {
      return (await issues.state(open.issueNumber)) === 'closed';
    } catch {
      return false;
    }
  }

  /** Counts good days against the frozen baseline; RECOVERY_DAYS in a row closes the issue. */
  private async trackRecovery(
    open: NonNullable<Awaited<ReturnType<ScanStore['openIssue']>>>,
    scanId: string,
    recovered: boolean | null,
    metrics: ItemMetrics,
    reportId: string,
  ): Promise<void> {
    const { store, issues, log } = this.options;
    // An older day's result arriving late (scans overlapping at midnight) does not move the count either way.
    if (open.lastGoodScanId !== null && scanId < open.lastGoodScanId) return;
    // The day is on another Lighthouse version than the issue's baseline, and the verdict alone cannot judge this
    // drop: the day is not judged. Nothing is written to the count: it is not a good day, so (as with a day with no
    // result) the "in a row" rule below starts any run again from the next good day; and it is not a bad day, so it
    // does not undo one either. A single canary day on another version therefore costs one day, not the run.
    if (recovered === null) {
      // Already judged back for RECOVERY_DAYS in a row on comparable days, and only the close failed: try the close
      // again, since later days may all be on the other version and never reach the retry below.
      if (open.goodDays >= RECOVERY_DAYS) {
        // No table: this day was not judged, and its numbers are on another version than the baseline.
        await this.closeRecovered(open, scanId, null);
        return;
      }
      // Say on the issue, once per version (by major and minor, as everywhere else), why it is not closing.
      const version = metrics.lighthouseVersion ?? null;
      if (!issues || !version || (open.versionNoted && sameVersion(open.versionNoted, version))) return;
      try {
        await issues.comment(open.issueNumber, versionChangeComment(open.baseline, version));
      } catch (error) {
        log.warn(`daily scan ${scanId}: could not comment on issue #${open.issueNumber}: ${messageOf(error)}`);
        return;
      }
      // The comment is posted: record that apart from it, tried twice (as an issue record is), so a failed write
      // is logged as what it is and, unless both tries fail, does not post the same comment again tomorrow.
      const note = () => store.updateIssue(open, { versionNoted: version });
      await note()
        .catch(() => note())
        .catch((error) =>
          log.warn(`daily scan ${scanId}: commented on issue #${open.issueNumber} but could not record it (${messageOf(error)}); the comment may be posted again`),
        );
      return;
    }
    if (!recovered) {
      if (open.goodDays !== 0 || open.recoveryCommented) await store.updateIssue(open, { goodDays: 0, recoveryCommented: false });
      return;
    }
    // The same day again, or an older day's result arriving late: it does not move the count.
    if (open.lastGoodScanId !== null && scanId <= open.lastGoodScanId) return;
    // Already back for RECOVERY_DAYS in a row, but the close failed: try it again on this good day.
    const reached = open.goodDays >= RECOVERY_DAYS;
    // "In a row": a good day counts on from the last one only when that was the day before. A day with no
    // result between them (failed, skipped, not scanned) breaks the run, and the count starts again.
    const goodDays = reached ? open.goodDays : open.goodDays > 0 && open.lastGoodScanId === previousDay(scanId) ? open.goodDays + 1 : 1;
    await store.updateIssue(open, { goodDays, lastGoodScanId: scanId });
    if (goodDays < RECOVERY_DAYS) return;
    await this.closeRecovered(open, scanId, { metrics, reportId });
  }

  /**
   * Posts the recovery comment (once) and closes an issue that is back at its baseline; a failed close is tried
   * again later. `goodDay` is the good day that reached the recovery, shown in the comment's table; null when
   * the close is retried on a day that was not judged, whose numbers say nothing about the baseline.
   */
  private async closeRecovered(
    open: NonNullable<Awaited<ReturnType<ScanStore['openIssue']>>>,
    scanId: string,
    goodDay: { metrics: ItemMetrics; reportId: string } | null,
  ): Promise<void> {
    const { store, issues, log } = this.options;
    if (!issues) {
      log.info(`daily scan ${scanId}: ${open.url} (${open.strategy}) recovered; the perf issue flow is off, so issue #${open.issueNumber} stays open`);
      return;
    }
    try {
      if (!open.recoveryCommented) {
        // A good day whose score could not be compared was judged by the verdict alone: no score table for it.
        const frozen = frozenBaseline(open.baseline);
        const comment = !goodDay
          ? recoveryCommentWithoutTable(open.lastGoodScanId)
          : scoreComparable(frozen, goodDay.metrics)
            ? recoveryComment(open.baseline, goodDay.metrics, scanId, reportLink(this.options.publicUrl, goodDay.reportId))
            : recoveryCommentByVerdict(frozen, goodDay.metrics, scanId, reportLink(this.options.publicUrl, goodDay.reportId));
        await issues.comment(open.issueNumber, comment);
        await store.updateIssue(open, { recoveryCommented: true });
      }
      await issues.close(open.issueNumber);
      await store.updateIssue(open, { state: 'closed', closedAt: this.now() });
      log.info(`daily scan ${scanId}: closed issue #${open.issueNumber}, ${open.url} (${open.strategy}) is back at its baseline`);
    } catch (error) {
      log.warn(`daily scan ${scanId}: could not close issue #${open.issueNumber}: ${messageOf(error)}`);
    }
  }
}

function newItem(scanId: string, url: string, group: PageGroup, strategy: Strategy, kind: ScanItem['kind'], order: number, now: Date): ScanItem {
  return {
    scanId,
    url,
    group,
    strategy,
    kind,
    order,
    status: 'queued',
    tries: 0,
    leaseOwner: null,
    leaseUntil: null,
    reportId: null,
    error: null,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    baseline: null,
    delta: null,
    drop: false,
  };
}

function historyMetrics(item: ScanItem): ItemMetrics & { reportId: string | null } {
  return {
    score: item.score ?? 0,
    scoreMin: item.scoreMin ?? 0,
    scoreMax: item.scoreMax ?? 0,
    lcp: item.lcp ?? null,
    tbt: item.tbt ?? null,
    cls: item.cls ?? null,
    fcp: item.fcp ?? null,
    speedIndex: item.speedIndex ?? null,
    verdict: item.verdict ?? 'PASS',
    lighthouseVersion: item.lighthouseVersion ?? null,
    reportId: item.reportId,
  };
}

function delta(item: ScanItem, metrics: ItemMetrics): number | null {
  return item.baseline ? metrics.score - item.baseline.score : null;
}

/**
 * A report read error that no retry can fix: the stored report is not valid JSON (the MongoDB
 * store parses it; the file store already returns null for that), or its id is one the file
 * store refuses. Anything else (a dropped connection, a timeout) may pass, and is tried again.
 */
export function isPermanentReadError(error: unknown): boolean {
  return error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('invalid reportId'));
}

function isDuplicate(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
