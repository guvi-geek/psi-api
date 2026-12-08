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
 * The baseline from earlier finished days, newest first. Null below
 * BASELINE_MIN_DAYS: with fewer days a drop is not checked.
 */
export function baselineOf(history: Array<ItemMetrics & { reportId?: string | null }>): Baseline | null {
  const days = history.slice(0, BASELINE_DAYS);
  if (days.length < BASELINE_MIN_DAYS) return null;
  const of = (key: 'lcp' | 'tbt' | 'cls' | 'fcp' | 'speedIndex') =>
    median(days.map((day) => day[key]).filter((value): value is number => typeof value === 'number'));
  return {
    score: median(days.map((day) => day.score))!,
    lcp: of('lcp'),
    tbt: of('tbt'),
    cls: of('cls'),
    fcp: of('fcp'),
    speedIndex: of('speedIndex'),
    verdict: days.filter((day) => day.verdict === 'PASS').length > days.length / 2 ? 'PASS' : 'FAIL',
    reportId: days[0]!.reportId ?? null,
    days: days.length,
  };
}

/** A drop: the verdict goes from PASS to FAIL, or the score is DROP_POINTS or more under the baseline. */
export function isDrop(baseline: Pick<Baseline, 'score' | 'verdict'>, today: Pick<ItemMetrics, 'score' | 'verdict'>): boolean {
  if (baseline.verdict === 'PASS' && today.verdict === 'FAIL') return true;
  return today.score <= baseline.score - DROP_POINTS;
}

/**
 * Back at the baseline: the score within RECOVERY_POINTS of it, and the verdict not turned
 * from PASS to FAIL. Stricter than "not a drop", so an issue does not close at 9 points down.
 */
export function isRecovered(baseline: Pick<Baseline, 'score' | 'verdict'>, today: Pick<ItemMetrics, 'score' | 'verdict'>): boolean {
  if (baseline.verdict === 'PASS' && today.verdict === 'FAIL') return false;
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

export function issueTitle(url: string, strategy: Strategy, baseline: Pick<Baseline, 'score'>, today: Pick<ItemMetrics, 'score'>): string {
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

/** The UI link of a report. */
export function reportLink(publicUrl: string, reportId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/#/report/${encodeURIComponent(reportId)}`;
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
    `Baseline: the median of the last ${baseline.days} scanned days. Each day is the median of 10 PSI runs.`,
    '',
    metricsTable(baseline, today),
    '',
    ...links,
    '',
    `This issue closes by itself after ${RECOVERY_DAYS} days in a row back at the baseline. A later failing day adds no comment.`,
  ].join('\n');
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
