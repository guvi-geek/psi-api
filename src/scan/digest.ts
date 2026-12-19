/**
 * The weekly digest (item 8): one GitHub issue a week in psi-api, for perf ops. Pure functions only: which
 * week is due, and what its issue says. The daily scan (daily-scan.ts) reads the data and opens the issue.
 * It uses psi-api's own data only (scan results, perf issues, late-scan alerts, PSI calls): no website text.
 */
import type { Strategy } from '../types.js';
import { istDate, istTime, pathOf, type Verdict } from './rules.js';

export const DIGEST_LABEL = 'scan-digest';
/** The days a digest covers: Tuesday to Monday, the Monday it opens on included. */
export const DIGEST_DAYS = 7;
/**
 * How long Monday's scan must stay finished before the digest opens (code review #3): a second run queued
 * as the scan finishes, or a Retry, reopens it within moments, and its results belong in this digest.
 */
export const DIGEST_SETTLE_MS = 10 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST day `days` after `day` (negative: before). */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The Monday (IST date) of the week `now` falls in, India time. */
export function weekMonday(now: Date): string {
  const today = istDate(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 is Sunday
  return addDays(today, -((weekday + 6) % 7));
}

/** The ISO week of a Monday, "2026-W51": the week belongs to the year of its Thursday. */
export function isoWeek(monday: string): string {
  const thursday = addDays(monday, 3);
  const year = Number(thursday.slice(0, 4));
  const dayOfYear = Math.round((Date.parse(`${thursday}T00:00:00Z`) - Date.UTC(year, 0, 1)) / DAY_MS) + 1;
  return `${year}-W${String(Math.floor((dayOfYear - 1) / 7) + 1).padStart(2, '0')}`;
}

/**
 * The ISO week a digest opened on `monday` covers: its Tuesday's, the week six of its seven days fall in. Monday's own
 * ISO week starts that Monday, so it would hold only one of them (item 8 code review #3).
 */
export function digestWeek(monday: string): string {
  // isoWeek takes a Monday: the Monday before is in the same ISO week as the Tuesday (code review #1, second review).
  return isoWeek(addDays(monday, -DIGEST_DAYS));
}

/** The scan days a digest opened on `monday` covers, and the 7 before them it compares with. */
export function digestDays(monday: string): { from: string; to: string; previousFrom: string; previousTo: string } {
  return {
    from: addDays(monday, -(DIGEST_DAYS - 1)),
    to: monday,
    previousFrom: addDays(monday, -(2 * DIGEST_DAYS - 1)),
    previousTo: addDays(monday, -DIGEST_DAYS),
  };
}

/** One page's daily result (a finished daily item). */
export interface DigestItem {
  scanId: string;
  url: string;
  strategy: Strategy;
  group: string;
  verdict?: Verdict | null;
}

export interface DigestIssue {
  issueNumber: number;
  issueUrl: string;
  url: string;
  strategy: Strategy;
  openScanId: string;
}

export interface DigestData {
  monday: string;
  /** Each scan day's run in the 7 days; a day with none is missing. */
  runs: Array<{ scanId: string; status: string; total: number }>;
  /** Finished daily items of this week and the week before. */
  items: DigestItem[];
  /** The pages on now that this week's scans tried, once per strategy the scan runs: a pair with no result this week is listed. */
  expected: Array<{ url: string; strategy: Strategy; group: string }>;
  /**
   * Where "opened" and "closed" start: when last week's digest opened, so an issue between that digest and
   * Tuesday is in this one (code review #2); Tuesday 00:00 IST when there was none last week.
   */
  issuesSince: Date;
  issuesOpened: DigestIssue[];
  issuesClosed: DigestIssue[];
  issuesOpen: DigestIssue[];
  /** Late-scan alerts (item 4) for days of this week. */
  alerts: Array<{ scanId: string; issueNumber: number; issueUrl: string; state: string }>;
  /**
   * PSI calls counted per day (item 7): empty when none was counted these 7 days. Null when none was ever
   * counted up to them (the days before the counter existed).
   */
  psiCalls: Array<{ day: string; calls: number }> | null;
  psiDailyQuota: number;
  /** Last week's digest issue while it is still open: it closes as this one opens. Null otherwise. */
  previousDigest: number | null;
}

const STRATEGY_ORDER: Record<string, number> = { mobile: 0, desktop: 1 };
const pageKey = (item: { url: string; strategy: string }) => `${item.strategy} ${item.url}`;
const label = (item: { url: string; strategy: string }) => `${pathOf(item.url)} (${item.strategy})`;

/** Each page's latest result between two days: one per page and strategy, its newest scan day's verdict. */
export function latestResults(items: DigestItem[], from: string, to: string): Map<string, DigestItem> {
  const latest = new Map<string, DigestItem>();
  for (const item of items) {
    if (item.scanId < from || item.scanId > to || (item.verdict !== 'PASS' && item.verdict !== 'FAIL')) continue;
    const seen = latest.get(pageKey(item));
    if (!seen || item.scanId > seen.scanId) latest.set(pageKey(item), item);
  }
  return latest;
}

/** Passing and failing pages by group and strategy. */
function tally(results: Map<string, DigestItem>): Map<string, { group: string; strategy: string; pass: number; fail: number }> {
  const rows = new Map<string, { group: string; strategy: string; pass: number; fail: number }>();
  for (const item of results.values()) {
    const key = `${item.group} ${item.strategy}`;
    const row = rows.get(key) ?? { group: item.group, strategy: item.strategy, pass: 0, fail: 0 };
    if (item.verdict === 'PASS') row.pass += 1;
    else row.fail += 1;
    rows.set(key, row);
  }
  return rows;
}

export function digestTitle(monday: string): string {
  const { from, to } = digestDays(monday);
  return `Weekly scan digest: ${from} to ${to}`;
}

export function digestBody(data: DigestData, publicUrl: string): string {
  const { from, to, previousFrom, previousTo } = digestDays(data.monday);
  const thisWeek = latestResults(data.items, from, to);
  const lastWeek = latestResults(data.items, previousFrom, previousTo);
  const lines: string[] = [
    `The daily scan from ${from} to ${to} (mostly ISO week ${digestWeek(data.monday)}: Tuesday to the following Monday). Each page counts once per strategy, by its latest result in these 7 days; the change is against the 7 days before (${previousFrom} to ${previousTo}).`,
    '',
  ];

  // Scan days.
  const byDay = new Map(data.runs.map((run) => [run.scanId, run]));
  const missed: string[] = [];
  let finished = 0;
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const run = byDay.get(day);
    if (run && run.total > 0 && run.status === 'done') finished += 1;
    else if (!run || run.total === 0) missed.push(`${day} (no scan)`);
    else missed.push(`${day} (${run.status === 'stopped' ? 'stopped' : 'not finished'})`);
  }
  lines.push(`**Scans:** ${finished} of ${DIGEST_DAYS} days finished.${missed.length > 0 ? ` Not finished: ${missed.join(', ')}.` : ''}`, '');

  // Pages.
  lines.push('**Pages**', '');
  const now = tally(thisWeek);
  const before = tally(lastWeek);
  const keys = [...new Set([...now.keys(), ...before.keys()])].sort((a, b) => {
    const [ga, sa] = a.split(' ') as [string, string];
    const [gb, sb] = b.split(' ') as [string, string];
    return ga.localeCompare(gb) || (STRATEGY_ORDER[sa] ?? 9) - (STRATEGY_ORDER[sb] ?? 9);
  });
  if (keys.length === 0) {
    lines.push('No page has a result in these 7 days or the 7 before.');
  } else {
    lines.push('| Group | Strategy | Passing | Failing | Passing, change |', '|---|---|---|---|---|');
    for (const key of keys) {
      const row = now.get(key);
      const old = before.get(key);
      const [group, strategy] = key.split(' ') as [string, string];
      const pass = row?.pass ?? 0;
      const change = old ? `${pass - old.pass > 0 ? '+' : ''}${pass - old.pass}` : 'new';
      lines.push(`| ${group} | ${strategy} | ${pass} | ${row?.fail ?? 0} | ${change} |`);
    }
  }
  const nowFailing = [...thisWeek.values()].filter((item) => item.verdict === 'FAIL' && lastWeek.get(pageKey(item))?.verdict === 'PASS');
  const nowPassing = [...thisWeek.values()].filter((item) => item.verdict === 'PASS' && lastWeek.get(pageKey(item))?.verdict === 'FAIL');
  const noResult = data.expected.filter((page) => !thisWeek.has(pageKey(page)));
  const list = (pages: Array<{ url: string; strategy: string }>) => [...pages].sort((a, b) => label(a).localeCompare(label(b))).map(label).join(', ');
  if (nowFailing.length > 0) lines.push('', `Failing now, passing the week before: ${list(nowFailing)}.`);
  if (nowPassing.length > 0) lines.push('', `Passing now, failing the week before: ${list(nowPassing)}.`);
  if (noResult.length > 0) lines.push('', `No result in these 7 days: ${list(noResult)}.`);
  lines.push('');

  // Perf issues.
  const issueLine = (issue: DigestIssue) => `  - [#${issue.issueNumber}](${issue.issueUrl}) ${label(issue)}, drop on ${issue.openScanId}`;
  const issueList = (title: string, issues: DigestIssue[]) => {
    lines.push(`- ${title}: ${issues.length === 0 ? 'none' : issues.length}`);
    for (const issue of [...issues].sort((a, b) => a.issueNumber - b.issueNumber)) lines.push(issueLine(issue));
  };
  const since = `${istDate(data.issuesSince)} ${istTime(data.issuesSince)} IST`;
  lines.push('**Perf issues**', '');
  issueList(`Opened since ${since}`, data.issuesOpened);
  issueList(`Closed since ${since}`, data.issuesClosed);
  issueList('Open now', data.issuesOpen);
  lines.push('');

  // Late scans (item 4).
  if (data.alerts.length === 0) {
    lines.push('**Late scans:** none.', '');
  } else {
    lines.push(`**Late scans:** ${data.alerts.length}`, '');
    for (const alert of [...data.alerts].sort((a, b) => a.scanId.localeCompare(b.scanId))) {
      lines.push(`- [#${alert.issueNumber}](${alert.issueUrl}) for ${alert.scanId} (${alert.state === 'open' ? 'still open' : 'closed'})`);
    }
    lines.push('');
  }

  // PSI calls (item 7).
  const quota = data.psiDailyQuota.toLocaleString('en-US');
  if (!data.psiCalls) {
    lines.push(`**PSI calls:** not counted in these 7 days. The server counts them from now on, against a daily quota of ${quota}.`, '');
  } else if (data.psiCalls.length === 0) {
    lines.push(`**PSI calls:** none in these 7 days (daily quota ${quota}).`, '');
  } else {
    const calls = new Map(data.psiCalls.map((day) => [day.day, day.calls]));
    lines.push('**PSI calls** (the server only, retries included)', '', '| Day | Calls |', '|---|---|');
    let total = 0;
    let busiest = 0;
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const count = calls.get(day) ?? 0;
      total += count;
      busiest = Math.max(busiest, count);
      lines.push(`| ${day} | ${count.toLocaleString('en-US')} |`);
    }
    lines.push('', `${total.toLocaleString('en-US')} in all; the busiest day used ${busiest.toLocaleString('en-US')} of the daily quota of ${quota}.`, '');
  }

  lines.push(`- Daily scan view: ${publicUrl.replace(/\/+$/, '')}/#/scan`);
  if (data.previousDigest !== null) lines.push(`- Last week's digest: #${data.previousDigest}, which closes as this one opens.`);
  lines.push('', "This issue closes when next week's digest opens.");
  return lines.join('\n');
}
