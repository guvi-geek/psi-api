/**
 * The daily scan's rules, with no I/O (#20): when a scan is due, the baseline a
 * day is compared with, what counts as a speed drop or a recovery, and the text
 * of the GitHub issue a confirmed drop opens.
 */
import type { Strategy } from '../types.js';

/** India has one zone and no daylight saving: IST is always UTC+05:30. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** The IST date, `YYYY-MM-DD`. It is also the scan's id: one scan per IST day. */
export function istDate(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The IST clock time, `HH:MM`. */
export function istTime(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
}

/** The IST day after a scan day ("2026-12-08" → "2026-12-09"). */
export function nextDay(scanId: string): string {
  return new Date(Date.parse(`${scanId}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Hours after the scan time by which the day's scan should be done; past them, a late scan opens an alert. */
export const STALL_AFTER_HOURS = 3;

/**
 * The hours from SCAN_ALERT_AFTER_HOURS: a number above 0 and under 24 (a deadline past the next
 * day's scan would never be checked). Empty or not such a number: STALL_AFTER_HOURS, with a warning
 * for a bad value. A bad value never turns anything off.
 */
export function stallHoursFrom(value: string | undefined): { hours: number; warning: string | null } {
  const text = value?.trim();
  if (!text) return { hours: STALL_AFTER_HOURS, warning: null };
  const hours = Number(text);
  if (Number.isFinite(hours) && hours > 0 && hours < 24) return { hours, warning: null };
  return { hours: STALL_AFTER_HOURS, warning: `SCAN_ALERT_AFTER_HOURS must be a number of hours above 0 and under 24, not "${text}"; using ${STALL_AFTER_HOURS}` };
}

/** The moment a scan day's scan is due to be done: its scan time (IST) plus `hours`. */
export function stallDeadline(scanId: string, timeIst: string, hours: number): Date {
  const [hh, mm] = timeIst.split(':').map(Number) as [number, number];
  return new Date(Date.parse(`${scanId}T00:00:00+05:30`) + ((hh * 60 + mm) * 60 + hours * 3600) * 1000);
}

/**
 * The scan day to check: the latest day whose deadline has passed, while that deadline is under a
 * day old. Each day's window runs from its deadline to the next day's, so every moment falls in
 * exactly one. A deadline can be up to 48 hours after its day starts (a scan time under 24 hours
 * plus under 24 hours), so the day can be today, yesterday or the day before.
 */
export function stallDue(now: Date, timeIst: string, hours: number): string | null {
  const today = istDate(now);
  for (const day of [today, previousDay(today), previousDay(previousDay(today))]) {
    const deadline = stallDeadline(day, timeIst, hours).getTime();
    if (now.getTime() >= deadline && now.getTime() < deadline + 24 * 3600 * 1000) return day;
  }
  return null;
}

/** What a late scan's alert says about how far the scan got. */
export interface StallState {
  scanId: string;
  timeIst: string;
  hours: number;
  /**
   * Null when no scan was started that day. `waiting` counts the daily items still queued or running;
   * `secondRuns` the same-day second runs of drops, which also keep the scan from finishing.
   */
  run: { total: number; done: number; failed: number; waiting: number; secondRuns?: number; trigger: 'schedule' | 'manual'; startedAt: Date } | null;
  /** The item running longest, when one is: a daily item, or a second run (`kind: 'confirm'`). */
  oldestRunning: { url: string; strategy: string; kind?: 'scan' | 'confirm'; startedAt: Date | null; leaseUntil: Date | null } | null;
  /**
   * The day's own deadline, when later than the scan time plus the hours: `from` says what it counts from (the
   * scan's own start, or the switch-on time). Missing: the scan time plus the hours.
   */
  deadline?: { at: Date; from: 'start' | 'switchOn' };
}

/** The start of every late-scan alert title of a day: how an issue opened for that day is found again. */
export function stallTitlePrefix(scanId: string): string {
  return `Daily scan late: ${scanId} `;
}

const istClock = (when: Date) => `${istDate(when)} ${istTime(when)} IST`;

export function stallTitle(state: Pick<StallState, 'scanId' | 'run'>): string {
  if (!state.run) return `Daily scan late: ${state.scanId} did not start`;
  const { done, failed, total, waiting, secondRuns = 0 } = state.run;
  // Every daily item has its result, and only second runs hold the scan open: say that, not "stuck at 50 of 50".
  if (waiting === 0 && secondRuns > 0) return `Daily scan late: ${state.scanId} waiting on ${secondRuns} second run${secondRuns === 1 ? '' : 's'}`;
  return `Daily scan late: ${state.scanId} stuck at ${done + failed} of ${total} items`;
}

export function stallBody(state: StallState, publicUrl: string): string {
  const deadline = istClock(state.deadline?.at ?? stallDeadline(state.scanId, state.timeIst, state.hours));
  const after = !state.deadline ? 'later' : state.deadline.from === 'start' ? 'after it started' : 'after the scan was switched on';
  const lines = [`The daily scan for ${state.scanId} (scan time ${state.timeIst} IST) was not done by ${deadline}, ${state.hours} hours ${after}.`, ''];
  if (!state.run) {
    lines.push(
      'No scan was started that day. The scan starts by itself at the scan time when it is on and at least one page is on, so check the page list and the server log.',
    );
  } else {
    const { run } = state;
    lines.push(
      `It started at ${istClock(run.startedAt)} (${run.trigger === 'manual' ? 'Run now' : 'scheduled'}) and has ${run.done} of ${run.total} items done, ${run.failed} failed, ${run.waiting} still queued or running.`,
    );
    if (run.secondRuns) {
      lines.push(`${run.secondRuns} second run${run.secondRuns === 1 ? '' : 's'} of a drop (same-day confirmation) still queued or running, which also keep the scan from finishing.`);
    }
    if (state.oldestRunning) {
      const item = state.oldestRunning;
      lines.push(
        '',
        `Running longest: ${item.url} (${item.strategy}${item.kind === 'confirm' ? ', second run' : ''}), since ${item.startedAt ? istClock(item.startedAt) : 'an unknown time'}${item.leaseUntil ? `, lease until ${istClock(item.leaseUntil)}` : ''}.`,
      );
    }
  }
  lines.push(
    '',
    `- Daily scan view: ${publicUrl.replace(/\/+$/, '')}/#/scan`,
    '',
    'This issue closes by itself when the scan finishes. The server cannot report its own downtime: this alert covers a scan that did not start, or stalled, while the server was up.',
  );
  return lines.join('\n');
}

/** The comment that closes a late scan's alert. */
export function stallEndComment(scanId: string, run: { status: string; finishedAt: Date | null; done: number; failed: number } | null): string {
  if (!run) return `No scan ran for ${scanId}. Closing; the next day's scan starts at its scan time.`;
  if (run.status === 'stopped') return `The scan for ${scanId} was stopped: a newer scan started. Closing.`;
  return `The scan for ${scanId} finished${run.finishedAt ? ` at ${istClock(run.finishedAt)}` : ''}: ${run.done} done, ${run.failed} failed. Closing.`;
}

/** The IST day before a scan day ("2026-12-08" → "2026-12-07"). */
export function previousDay(scanId: string): string {
  return new Date(Date.parse(`${scanId}T00:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export type Verdict = 'PASS' | 'FAIL';

/** The numbers a scan item keeps from its report. */
export interface ItemMetrics {
  score: number;
  scoreMin: number;
  scoreMax: number;
  lcp: number | null;
  tbt: number | null;
  cls: number | null;
  fcp: number | null;
  speedIndex: number | null;
  verdict: Verdict;
  /**
   * The Lighthouse version PSI used. PSI picks it, not the caller, and a new version can move
   * scores by itself. Null or missing: not known (a day saved before versions were stored).
   */
  lighthouseVersion?: string | null;
}

/** What a day is compared with: the medians of the last 7 finished days, and the verdict most of those days had. */
export interface Baseline {
  score: number;
  lcp: number | null;
  tbt: number | null;
  cls: number | null;
  fcp: number | null;
  speedIndex: number | null;
  /**
   * PASS when more than half the baseline days passed, else FAIL: a drop is PASS turning to FAIL.
   * Taken from the same days as the score, so one odd day (an unconfirmed drop, a lucky PASS)
   * can neither hide a real drop nor make an ordinary day look like one.
   */
  verdict: Verdict;
  /** The newest baseline day's report, linked from the issue. */
  reportId: string | null;
  days: number;
  /**
   * The Lighthouse version the baseline was built for: the day being judged. Null: not known,
   * and the score is compared as before versions were stored. Missing on baselines saved before.
   */
  lighthouseVersion?: string | null;
  /**
   * False while that version has fewer than BASELINE_MIN_DAYS days: the 10 point rule is
   * paused, and `score` is from earlier versions, shown but not compared. The PASS to FAIL
   * rule stays on. Missing on baselines saved before: on.
   */
  scoreRule?: boolean;
  /** Days on that version among the baseline days. */
  versionDays?: number;
}

/** Days the baseline reads, and the fewest it needs before any drop is checked. */
export const BASELINE_DAYS = 7;
export const BASELINE_MIN_DAYS = 3;
/** A score this many points under the baseline is a drop. */
export const DROP_POINTS = 10;
/** Good days in a row that close an issue. */
export const RECOVERY_DAYS = 2;
/** A good day is within this many points of the frozen baseline: half the drop threshold, so a page does not open and close an issue by hovering near it. */
export const RECOVERY_POINTS = 5;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The part of a Lighthouse version that can move scores: major and minor ("13.7.0" → "13.7").
 * A patch release (13.7.0 to 13.7.1) fixes bugs and comes every few weeks; treating it as a new
 * version would turn the 10 point rule off on every page for days each time. A version that is
 * not in that form is kept whole.
 */
export function versionKey(version: string): string {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?/.exec(version);
  return match ? `${match[1]}.${match[2]}` : version;
}

/**
 * Two Lighthouse versions match when their major and minor parts are equal (a patch release
 * does not count), or when either is not known (as before versions were stored).
 */
export function sameVersion(a: string | null | undefined, b: string | null | undefined): boolean {
  return !a || !b || versionKey(a) === versionKey(b);
}

/**
 * Stands for the version of an open issue's frozen baseline when it is not known. It matches no
 * real version (a measured day never carries it: "unknown" from PSI is stored as null), only an
 * unknown day.
 */
export const UNKNOWN_VERSION = 'unknown';

/**
 * An open issue's frozen baseline, as the day is judged against it. With no known version (its
 * report was gone or unreadable at the fill, or PSI named none on the day it opened), it could be
 * on any version, so it must not match a day on a known one: that would compare scores across
 * versions and could close the issue only because a new version scores higher. As for days in
 * baselineOf, an unknown version counts as another version, never as this one.
 *
 * Only a version filled as not known (null) is unknown. A missing one (undefined) means the fill
 * has not reached the issue yet: it is left as it is, and the caller does not judge the issue
 * until it has been filled.
 */
export function frozenBaseline<T extends Pick<Baseline, 'lighthouseVersion'>>(baseline: T): T {
  return baseline.lighthouseVersion === null ? { ...baseline, lighthouseVersion: UNKNOWN_VERSION } : baseline;
}

/**
 * The baseline from earlier finished days, newest first, for a day measured on `version`. Null
 * below BASELINE_MIN_DAYS: with fewer days a drop is not checked.
 *
 * The verdict reads the last BASELINE_DAYS days of every version, so a page that turns from
 * PASS to FAIL on a new Lighthouse version is still a drop. The score and metrics read only the
 * days on `version`: a new version can move scores by itself. With fewer than BASELINE_MIN_DAYS
 * such days the 10 point rule is paused (`scoreRule: false`) rather than comparing across
 * versions, and rather than starting a fresh baseline from 1 or 2 days, which would make a
 * real drop on those days the new normal.
 *
 * When `version` is known, only days known to be on it count: a day of unknown version (saved
 * before versions were stored and not filled yet, or whose report is gone) could be on any
 * version, and enough of them would switch the 10 point rule back on across a real update. They
 * still count for the verdict. When `version` is not known (PSI did not say), every day counts,
 * as before versions were stored.
 */
export function baselineOf(history: Array<ItemMetrics & { reportId?: string | null }>, version: string | null = null): Baseline | null {
  const days = history.slice(0, BASELINE_DAYS);
  if (days.length < BASELINE_MIN_DAYS) return null;
  const onVersion = version ? days.filter((day) => Boolean(day.lighthouseVersion) && sameVersion(day.lighthouseVersion, version)) : days;
  const scoreRule = onVersion.length >= BASELINE_MIN_DAYS;
  // Paused: the score still shows in the issue and the view, from every baseline day.
  const scoreDays = scoreRule ? onVersion : days;
  const of = (key: 'lcp' | 'tbt' | 'cls' | 'fcp' | 'speedIndex') =>
    median(scoreDays.map((day) => day[key]).filter((value): value is number => typeof value === 'number'));
  return {
    score: median(scoreDays.map((day) => day.score))!,
    lcp: of('lcp'),
    tbt: of('tbt'),
    cls: of('cls'),
    fcp: of('fcp'),
    speedIndex: of('speedIndex'),
    verdict: days.filter((day) => day.verdict === 'PASS').length > days.length / 2 ? 'PASS' : 'FAIL',
    // The newest day the score comes from, so the linked report is on the same version as the score shown.
    reportId: scoreDays[0]!.reportId ?? null,
    days: days.length,
    lighthouseVersion: version || null,
    scoreRule,
    versionDays: onVersion.length,
  };
}

type Judged = Pick<Baseline, 'score' | 'verdict' | 'lighthouseVersion' | 'scoreRule'>;
type Day = Pick<ItemMetrics, 'score' | 'verdict' | 'lighthouseVersion'>;

/**
 * Why the 10 point rule cannot compare this day's score with the baseline's, or null when it can.
 * - `new-version`: the baseline was built for this day's version when that version had fewer
 *   than BASELINE_MIN_DAYS days. A day's own baseline is built again each day, so this ends once
 *   the days exist; an open issue's frozen baseline keeps it until the issue closes.
 * - `other-version`: the day is on another version than the baseline was built for: a frozen
 *   issue baseline after a Lighthouse update, or a second run PSI served on another version.
 */
export function pauseReason(
  baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule'>,
  today: Pick<ItemMetrics, 'lighthouseVersion'>,
): 'new-version' | 'other-version' | null {
  if (!sameVersion(baseline.lighthouseVersion, today.lighthouseVersion)) return 'other-version';
  if (baseline.scoreRule === false) return 'new-version';
  return null;
}

/** Whether the 10 point rule may compare this day's score with the baseline's (see pauseReason). */
export function scoreComparable(baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule'>, today: Pick<ItemMetrics, 'lighthouseVersion'>): boolean {
  return pauseReason(baseline, today) === null;
}

/** Finished scan days the "what changed" window looks back over for a day judged good. */
export const LAST_GOOD_LOOKBACK_DAYS = 30;

/**
 * Whether a finished scan day was judged good: it had a baseline, the 10 point rule compared its
 * score with it, and it was not a drop (or a drop its same-day second run did not confirm). A day
 * with no baseline yet, or with the 10 point rule paused (a Lighthouse update), was not judged by
 * score: it may have been 20 points down and still saved as "no drop", so it is not a good day.
 */
export function judgedGood(day: {
  baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule'> | null;
  lighthouseVersion?: string | null;
  drop: boolean;
  confirmed?: boolean;
}): boolean {
  if (!day.baseline || !scoreComparable(day.baseline, day)) return false;
  return !day.drop || day.confirmed === false;
}

/** What opened a perf issue: the verdict turning from PASS to FAIL, or the score falling DROP_POINTS. */
export type DropKind = 'verdict' | 'score';

/**
 * The kind of a confirmed drop. `verdict` only when both runs of the day turned from PASS to FAIL
 * and neither also fell DROP_POINTS under a comparable baseline score: a page that went from 92
 * PASS to 50 FAIL is a score drop too, and passing again at 60 must not count as fixed.
 */
export function dropKind(
  baseline: Pick<Baseline, 'verdict' | 'score' | 'lighthouseVersion' | 'scoreRule'>,
  runs: Array<Pick<ItemMetrics, 'verdict' | 'score' | 'lighthouseVersion'>>,
): DropKind {
  const verdictTurned = baseline.verdict === 'PASS' && runs.every((run) => run.verdict === 'FAIL');
  const scoreFell = runs.some((run) => scoreComparable(baseline, run) && run.score <= baseline.score - DROP_POINTS);
  return verdictTurned && !scoreFell ? 'verdict' : 'score';
}

/**
 * A drop: the verdict goes from PASS to FAIL, or the score is DROP_POINTS or more under the
 * baseline. The second rule only when the scores are comparable (see scoreComparable).
 */
export function isDrop(baseline: Judged, today: Day): boolean {
  if (baseline.verdict === 'PASS' && today.verdict === 'FAIL') return true;
  if (!scoreComparable(baseline, today)) return false;
  return today.score <= baseline.score - DROP_POINTS;
}

/**
 * Back at the baseline: the score within RECOVERY_POINTS of it, and the verdict not turned
 * from PASS to FAIL. Stricter than "not a drop", so an issue does not close at 9 points down.
 *
 * When the scores are not comparable (a Lighthouse update since the issue opened), only an
 * issue opened by the verdict can be judged, by the verdict: PASS again is good, FAIL is not.
 * An issue opened by the score (or of unknown kind, saved before kinds were stored) cannot:
 * a PASS day says nothing about a score that fell while the page still passed. The result is
 * then null: the day is not judged. The caller writes nothing to the count for it; since it is
 * not a good day, the "in a row" rule starts a run again from the next good day, as after a day
 * with no result.
 */
export function isRecovered(baseline: Judged, today: Day, openedBy: DropKind | null = null): boolean | null {
  if (baseline.verdict === 'PASS' && today.verdict === 'FAIL') return false;
  if (!scoreComparable(baseline, today)) return openedBy === 'verdict' && baseline.verdict === 'PASS' ? true : null;
  return today.score >= baseline.score - RECOVERY_POINTS;
}

/** The path of a page, for the issue title: "/" for the home page. */
export function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}` || '/';
  } catch {
    return url;
  }
}

const round = (value: number) => Math.round(value);

/**
 * The start of every speed-drop issue title of one page and strategy, whatever the scores: how an issue GitHub made
 * for it, although its reply was lost, is found again.
 */
export function issueTitlePrefix(url: string, strategy: Strategy): string {
  return `Speed drop: ${pathOf(url)} (${strategy}), `;
}

export function issueTitle(
  url: string,
  strategy: Strategy,
  baseline: Pick<Baseline, 'score' | 'lighthouseVersion' | 'scoreRule'>,
  today: Pick<ItemMetrics, 'score' | 'lighthouseVersion'>,
): string {
  // Scores from different Lighthouse versions are not a drop: the title names the verdict change, which is.
  if (!scoreComparable(baseline, today)) return `Speed drop: ${pathOf(url)} (${strategy}), PASS to FAIL on ${lighthouseName(today.lighthouseVersion)}`;
  return `Speed drop: ${pathOf(url)} (${strategy}), score ${round(baseline.score)} to ${round(today.score)}`;
}

const ms = (value: number | null) => (value === null ? '—' : `${round(value)} ms`);
const cls = (value: number | null) => (value === null ? '—' : value.toFixed(3));

/** The rows of today against the baseline, as a Markdown table. */
function metricsTable(baseline: Baseline, today: ItemMetrics): string {
  const rows: Array<[string, string, string]> = [
    ['Score', String(round(baseline.score)), `${round(today.score)} (runs ${round(today.scoreMin)}–${round(today.scoreMax)})`],
    ['Verdict', baseline.verdict, today.verdict],
    ['LCP', ms(baseline.lcp), ms(today.lcp)],
    ['TBT', ms(baseline.tbt), ms(today.tbt)],
    ['CLS', cls(baseline.cls), cls(today.cls)],
    ['FCP', ms(baseline.fcp), ms(today.fcp)],
    ['Speed Index', ms(baseline.speedIndex), ms(today.speedIndex)],
  ];
  return ['| | Baseline | Today |', '| --- | --- | --- |', ...rows.map((row) => `| ${row.join(' | ')} |`)].join('\n');
}

/** "Lighthouse 13.7.0", or "an unknown Lighthouse version". */
function lighthouseName(version: string | null | undefined): string {
  return version && version !== UNKNOWN_VERSION ? `Lighthouse ${version}` : 'an unknown Lighthouse version';
}

/** Why the 10 point rule did not compare this day, in words for the issue and the view; null when it did. */
export function pauseNote(baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule' | 'versionDays'>, today: Pick<ItemMetrics, 'lighthouseVersion'>): string | null {
  const reason = pauseReason(baseline, today);
  if (reason === 'new-version') {
    const days = baseline.versionDays ?? 0;
    // Worded for both a day's own baseline and an open issue's frozen one: it says how the baseline was
    // built, not when the pause ends, which for a frozen baseline is only when the issue closes.
    return `This baseline was built when ${lighthouseName(baseline.lighthouseVersion)} had ${days} scan day${days === 1 ? '' : 's'} (fewer than ${BASELINE_MIN_DAYS}), so the 10 point rule does not compare against it. Its score is from earlier versions and is shown only.`;
  }
  if (reason === 'other-version') {
    return `This day is on ${lighthouseName(today.lighthouseVersion)} and the baseline is on ${lighthouseName(baseline.lighthouseVersion)}. Scores do not compare across versions, so the 10 point rule is off for this comparison.`;
  }
  return null;
}

/** The issue's line on the Lighthouse version, and on the 10 point rule when it is paused. */
export function versionNote(baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule' | 'versionDays'>, today: Pick<ItemMetrics, 'lighthouseVersion'>): string {
  const measured = `Measured on ${lighthouseName(today.lighthouseVersion)}.`;
  const paused = pauseNote(baseline, today);
  return paused ? `${measured} ${paused} This drop is the verdict turning from PASS to FAIL.` : measured;
}

/** The UI link of a report. */
export function reportLink(publicUrl: string, reportId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/#/report/${encodeURIComponent(reportId)}`;
}

/** The days between which the website changes that may explain a drop went live. */
export interface ChangesWindow {
  /** The website's repository (`owner/name`) and the branch it deploys from. */
  repo: string;
  branch: string;
  /** The first day of the window: the page's last good scan day, or its oldest baseline day when no good day is kept. */
  since: string;
  /** Whether `since` is the last good day (true), or the oldest baseline day for want of one (false). */
  sinceIsLastGood: boolean;
  /** The drop day. */
  until: string;
}

/**
 * The link to the website's commits on its branch in the window. Whole days: GitHub reads the
 * dates as UTC midnight, which is 05:30 India time, before the 07:00 scan. So `since` starts
 * just before the last good day's scan, and `until` is the day after the drop day, to take in
 * the drop day's own morning. The window may hold a few extra commits.
 *
 * GitHub filters by each commit's own date, not by when it reached the branch or went live. A
 * commit dated before the window but merged into the branch inside it (merged as is, without a
 * merge commit) is not listed; a merge commit made in the window is. The issue says so.
 */
export function changesLink(window: Pick<ChangesWindow, 'repo' | 'branch' | 'since' | 'until'>): string {
  const branch = window.branch.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${window.repo}/commits/${branch}/?since=${window.since}&until=${nextDay(window.until)}`;
}

/**
 * The issue's "what changed" lines. Only dates and a link: the issues repository can be public and
 * the website's private, so no commit or PR title and no author name is copied into the issue.
 */
export function changesSection(window: ChangesWindow): string {
  const from = window.sinceIsLastGood
    ? `${window.since}, the last good day`
    : `${window.since}, the oldest baseline day (no earlier day in the last ${LAST_GOOD_LOOKBACK_DAYS} was judged good)`;
  return [
    `**What changed:** website commits dated between ${from}, and ${window.until}, the drop day:`,
    `${changesLink(window)} (needs access to ${window.repo})`,
    '',
    'The list goes by commit date: a commit dated earlier but merged in this window without a merge commit is not in it.',
    'A drop can also have no code cause: page-builder content, a Tag Manager script, server or CDN response time, or PSI noise.',
  ].join('\n');
}

export function issueBody(options: {
  url: string;
  strategy: Strategy;
  scanId: string;
  baseline: Baseline;
  today: ItemMetrics;
  todayReportId: string;
  confirmReportId: string;
  publicUrl: string;
  /** The "what changed" window; left out, the issue has no such section. */
  changes?: ChangesWindow;
}): string {
  const { url, strategy, scanId, baseline, today, publicUrl } = options;
  const links = [
    `- Today (${scanId}): ${reportLink(publicUrl, options.todayReportId)}`,
    `- Second run that confirmed it: ${reportLink(publicUrl, options.confirmReportId)}`,
    ...(baseline.reportId ? [`- Latest baseline day: ${reportLink(publicUrl, baseline.reportId)}`] : []),
  ];
  return [
    `The daily scan found a speed drop on ${url} (${strategy}), and a second run the same day confirmed it.`,
    '',
    baselineSentence(baseline),
    '',
    versionNote(baseline, today),
    '',
    metricsTable(baseline, today),
    '',
    ...links,
    '',
    ...(options.changes ? [changesSection(options.changes), ''] : []),
    `This issue closes by itself after ${RECOVERY_DAYS} days in a row back at the baseline. A later failing day adds no comment.`,
  ].join('\n');
}

/**
 * Posted once per version when a day on another Lighthouse version cannot be judged against an
 * issue: scores do not compare across versions, and the verdict alone cannot show the drop is
 * fixed. Worded as "while": PSI may still be rolling the version out, and days back on the
 * baseline's version are judged as before and can close the issue.
 */
export function versionChangeComment(baseline: Pick<Baseline, 'lighthouseVersion'>, version: string): string {
  // A baseline of unknown version matches no measured day, so no later day can be judged by score: say that plainly.
  if (!baseline.lighthouseVersion || baseline.lighthouseVersion === UNKNOWN_VERSION) {
    return [
      `PSI measured this page on Lighthouse ${version}; the Lighthouse version of this issue's baseline is not known (PSI did not name it, or its report could not be read).`,
      'Scores are not compared across versions, and the verdict alone cannot show that this drop is fixed, so the scan cannot tell a recovery and this issue does not close by itself.',
      'Close it by hand once the page is fine: the next drop check then builds a baseline on the current version.',
    ].join('\n\n');
  }
  return [
    `PSI measured this page on Lighthouse ${version}; this issue's baseline is from ${lighthouseName(baseline.lighthouseVersion)}.`,
    'Scores do not compare across versions, and the verdict alone cannot show that this drop is fixed. So while PSI measures this page on another version than the baseline, the scan cannot tell a recovery, and this issue does not close by itself. Days back on the baseline\'s version are judged as before.',
    'If PSI stays on the new version, close this issue by hand once the page is fine: the next drop check then builds a baseline on the new version.',
  ].join('\n\n');
}

/**
 * Which days the baseline's score and its verdict come from. After a Lighthouse update they can
 * differ: the score reads only the days on the current version (versionDays), the verdict every
 * baseline day (days).
 */
export function baselineSentence(baseline: Pick<Baseline, 'days' | 'scoreRule' | 'versionDays' | 'lighthouseVersion'>): string {
  const runs = 'Each day is the median of 10 PSI runs.';
  const versionDays = baseline.versionDays ?? baseline.days;
  if (baseline.scoreRule !== false && versionDays < baseline.days) {
    return `Baseline: the score is the median of the last ${versionDays} scanned days on ${lighthouseName(baseline.lighthouseVersion)}; the verdict is the one most of the last ${baseline.days} scanned days had, on any version. ${runs}`;
  }
  return `Baseline: the median of the last ${baseline.days} scanned days. ${runs}`;
}

export function recoveryComment(baseline: Baseline, today: ItemMetrics, scanId: string, reportUrl: string): string {
  return [
    `Back at the baseline for ${RECOVERY_DAYS} days in a row (latest: ${scanId}). Closing.`,
    '',
    metricsTable(baseline, today),
    '',
    `- Latest report: ${reportUrl}`,
  ].join('\n');
}

/**
 * The recovery comment for an issue judged back by its verdict alone, because its score could not be
 * compared (see pauseReason): the good days were on another Lighthouse version than the baseline, or
 * the baseline was built while the 10 point rule was paused. No score table is shown, since it would
 * set scores side by side that are not comparable; only the verdict and the latest report.
 */
export function recoveryCommentByVerdict(
  baseline: Pick<Baseline, 'lighthouseVersion' | 'scoreRule'>,
  today: Pick<ItemMetrics, 'lighthouseVersion'>,
  scanId: string,
  reportUrl: string,
): string {
  const why =
    pauseReason(baseline, today) === 'new-version'
      ? `The baseline was built while ${lighthouseName(baseline.lighthouseVersion)} had fewer than ${BASELINE_MIN_DAYS} scan days, so its score is not compared`
      : `The baseline is on ${lighthouseName(baseline.lighthouseVersion)}, and scores do not compare across versions`;
  return [
    `PASS again for ${RECOVERY_DAYS} days in a row on ${lighthouseName(today.lighthouseVersion)} (latest: ${scanId}). Closing.`,
    '',
    `${why}. This drop was the verdict turning from PASS to FAIL, so it was judged by the verdict alone, and no score table is shown.`,
    '',
    `- Latest report: ${reportUrl}`,
  ].join('\n');
}

/**
 * The recovery comment when the close is retried on a day that was not judged (another Lighthouse
 * version): it names the last good day, and shows no table, since this day's numbers are not
 * comparable with the baseline and the good day's are not kept.
 */
export function recoveryCommentWithoutTable(lastGoodScanId: string | null): string {
  return `Back at the baseline for ${RECOVERY_DAYS} days in a row${lastGoodScanId ? ` (latest: ${lastGoodScanId})` : ''}. Closing.`;
}
