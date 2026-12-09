/**
 * The daily scan inside the server (#20). A tick once a minute starts the day's
 * scan when it is due and hands work to one worker; the tick itself only queues
 * and returns. The worker takes one item at a time with a lease, measures it
 * like a UI report (10 runs, median), and runs the drop check and issue flow.
 */
import { randomBytes } from 'node:crypto';
import type { ReportStore } from '../report-store.js';
import { runReport } from '../runner.js';
import type { AggregatedReport, Strategy } from '../types.js';
import { verdictWord } from '../verdict.js';
import { DROP_LABEL, type IssueClient } from './github.js';
import {
  BASELINE_DAYS,
  baselineOf,
  isDrop,
  isRecovered,
  issueBody,
  issueTitle,
  istDate,
  istTime,
  previousDay,
  RECOVERY_DAYS,
  recoveryComment,
  reportLink,
  type ItemMetrics,
} from './rules.js';
import type { PageGroup, ScanItem, ScanRun, ScanStore } from './scan-store.js';

export const TICK_MS = 60 * 1000;
export const LEASE_MS = 10 * 60 * 1000;
export const MAX_TRIES = 2;
/** How long a scan's creator has to insert its items before a tick adds any that are missing. */
export const REPAIR_AFTER_MS = 10 * 60 * 1000;
/** Confirmations are claimed after every daily item. */
const CONFIRM_ORDER = 100_000;

export interface ScanLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface DailyScanOptions {
  store: ScanStore;
  /** Where each scan report is saved, like a UI report. */
  reports: ReportStore;
  /** Null when GITHUB_ISSUES_TOKEN is not set: the issue flow is off. */
  issues: IssueClient | null;
  /** The UI's address, for report links in issues. */
  publicUrl: string;
  log: ScanLog;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  /** This process's lease token. */
  owner?: string;
}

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
  };
}

export class DailyScan {
  readonly owner: string;
  private readonly now: () => Date;
  private working: Promise<void> | null = null;
  /** The day the "no page is on" warning was last logged, so a tick a minute does not repeat it. */
  private noPagesLogged: string | null = null;
  private timer: NodeJS.Timeout | null = null;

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

  get store(): ScanStore {
    return this.options.store;
  }

  /** The scan's clock, which the routes share. */
  time(): Date {
    return this.now();
  }

  /** Ticks now, then once a minute. The timer does not keep the process alive. */
  start(): void {
    const tick = () =>
      void this.tick().catch((error) => this.options.log.warn(`daily scan tick failed: ${messageOf(error)}`));
    tick();
    this.timer = setInterval(tick, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Starts today's scan when it is due, returns expired leases to the queue, and wakes the worker. */
  async tick(): Promise<void> {
    const now = this.now();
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
    this.wake();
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
    const baseline = baselineOf(history.map(historyMetrics)) ?? null;
    // With an issue open, the day is compared with the baseline frozen when it opened.
    const compareWith = open ? open.baseline : baseline;
    const drop = compareWith !== null && isDrop(compareWith, metrics);
    const fields: Partial<ScanItem> = { ...metrics, reportId, finishedAt: now, baseline: compareWith, drop, error: null };
    fields.delta = compareWith === null ? null : metrics.score - compareWith.score;
    if (!(await store.finishItem(item, this.owner, fields))) {
      this.lostLease(item, reportId);
      return;
    }

    if (open) {
      await this.trackRecovery(open, item.scanId, isRecovered(open.baseline, metrics), metrics, reportId);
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

  private async openIssue(item: ScanItem, metrics: ItemMetrics, confirmReportId: string): Promise<void> {
    const { store, issues, log } = this.options;
    const label = `${item.url} (${item.strategy})`;
    if (!issues) {
      log.info(`daily scan ${item.scanId}: confirmed drop on ${label}; the perf issue flow is off (GITHUB_ISSUES_TOKEN is not set)`);
      return;
    }
    const baseline = item.baseline;
    if (!baseline || (await store.openIssue(item.url, item.strategy))) return;
    const scanItem = (await store.items(item.scanId)).find(
      (entry) => entry.kind === 'scan' && entry.url === item.url && entry.strategy === item.strategy,
    );
    // The title and table show the day's own run; the second run only confirmed it.
    const today = scanItem && scanItem.score !== undefined ? historyMetrics(scanItem) : metrics;
    let opened: { number: number; url: string };
    try {
      opened = await issues.open(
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
        }),
        [DROP_LABEL],
      );
    } catch (error) {
      // The drop still shows in the UI; the next confirmed drop tries again.
      log.warn(`daily scan ${item.scanId}: could not open the issue for ${label}: ${messageOf(error)}`);
      return;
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
        goodDays: 0,
        lastGoodScanId: null,
      });
    try {
      // The issue exists on GitHub now: a lost record would let the next drop open a second one.
      await record().catch(() => record());
      log.info(`daily scan ${item.scanId}: opened issue #${opened.number} for ${label}`);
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
    recovered: boolean,
    metrics: ItemMetrics,
    reportId: string,
  ): Promise<void> {
    const { store, issues, log } = this.options;
    // An older day's result arriving late (scans overlapping at midnight) does not move the count either way.
    if (open.lastGoodScanId !== null && scanId < open.lastGoodScanId) return;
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
    if (!issues) {
      log.info(`daily scan ${scanId}: ${open.url} (${open.strategy}) recovered; the perf issue flow is off, so issue #${open.issueNumber} stays open`);
      return;
    }
    try {
      if (!open.recoveryCommented) {
        await issues.comment(open.issueNumber, recoveryComment(open.baseline, metrics, scanId, reportLink(this.options.publicUrl, reportId)));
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
    reportId: item.reportId,
  };
}

function delta(item: ScanItem, metrics: ItemMetrics): number | null {
  return item.baseline ? metrics.score - item.baseline.score : null;
}

function isDuplicate(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
