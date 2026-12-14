/** Item 8: the weekly digest's week and text. Pure: no database. */
import { describe, expect, it } from 'vitest';
import { addDays, digestBody, digestDays, digestTitle, digestWeek, isoWeek, weekMonday, type DigestData } from '../src/scan/digest.js';

const at = (iso: string) => new Date(iso);

describe('the digest week', () => {
  it('finds the Monday of the India-time week, also across midnight', () => {
    // Monday 14 Dec 2026, 07:30 IST.
    expect(weekMonday(at('2026-12-14T02:00:00Z'))).toBe('2026-12-14');
    // Sunday 20 Dec, 23:00 IST: still the week of the 14th.
    expect(weekMonday(at('2026-12-20T17:30:00Z'))).toBe('2026-12-14');
    // Sunday 20 Dec at 19:00 UTC is Monday 21 Dec, 00:30 IST: the next week.
    expect(weekMonday(at('2026-12-20T19:00:00Z'))).toBe('2026-12-21');
  });

  it('names the ISO week by the year of its Thursday', () => {
    expect(isoWeek('2026-12-14')).toBe('2026-W51');
    expect(isoWeek('2024-12-30')).toBe('2025-W01');
    expect(isoWeek('2020-12-28')).toBe('2020-W53');
    expect(isoWeek('2026-01-05')).toBe('2026-W02');
    // A digest opened on Monday 14 Dec covers 8 to 14 Dec: six of its days are in W50, not Monday's W51 (code review #3).
    expect(digestWeek('2026-12-14')).toBe('2026-W50');
    expect(digestWeek('2026-01-05')).toBe('2026-W01');
    // 1 Jan 2027 is a Friday (second review #1): the digest of 29 Dec to 4 Jan is still 2026's week 53.
    expect(digestWeek('2027-01-04')).toBe('2026-W53');
    expect(digestWeek('2027-01-11')).toBe('2027-W01');
    expect(digestWeek('2021-01-11')).toBe('2021-W01');
  });

  it('covers Tuesday to Monday, and the 7 days before for the change', () => {
    expect(digestDays('2026-12-14')).toEqual({ from: '2026-12-08', to: '2026-12-14', previousFrom: '2026-12-01', previousTo: '2026-12-07' });
    expect(digestTitle('2026-12-14')).toBe('Weekly scan digest: 2026-12-08 to 2026-12-14');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('the digest text', () => {
  const page = (name: string) => `https://www.guvi.in/${name}`;
  const base: DigestData = {
    monday: '2026-12-14',
    runs: ['2026-12-08', '2026-12-09', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14'].map((scanId) => ({ scanId, status: 'done', total: 4 })).concat([
      { scanId: '2026-12-10', status: 'stopped', total: 4 },
    ]),
    items: [
      // Last week: home and courses pass on mobile, blog fails.
      { scanId: '2026-12-05', url: page(''), strategy: 'mobile', group: 'A', verdict: 'PASS' },
      { scanId: '2026-12-05', url: page('courses'), strategy: 'mobile', group: 'A', verdict: 'PASS' },
      { scanId: '2026-12-05', url: page('blog'), strategy: 'mobile', group: 'B', verdict: 'FAIL' },
      // This week: home passes, then courses fails on its latest day after passing earlier; blog passes now.
      { scanId: '2026-12-09', url: page(''), strategy: 'mobile', group: 'A', verdict: 'PASS' },
      { scanId: '2026-12-09', url: page('courses'), strategy: 'mobile', group: 'A', verdict: 'PASS' },
      { scanId: '2026-12-13', url: page('courses'), strategy: 'mobile', group: 'A', verdict: 'FAIL' },
      { scanId: '2026-12-14', url: page('blog'), strategy: 'mobile', group: 'B', verdict: 'PASS' },
      { scanId: '2026-12-14', url: page(''), strategy: 'desktop', group: 'A', verdict: 'PASS' },
    ],
    expected: [page(''), page('courses'), page('blog'), page('zen')].flatMap((url) => [
      { url, strategy: 'mobile' as const, group: url.endsWith('blog') ? 'B' : 'A' },
      { url, strategy: 'desktop' as const, group: url.endsWith('blog') ? 'B' : 'A' },
    ]),
    // Last week's digest opened Monday 7 Dec at 09:01 IST.
    issuesSince: new Date('2026-12-07T03:31:00Z'),
    issuesOpened: [{ issueNumber: 41, issueUrl: 'https://github.com/o/r/issues/41', url: page('courses'), strategy: 'mobile', openScanId: '2026-12-13' }],
    issuesClosed: [],
    issuesOpen: [{ issueNumber: 41, issueUrl: 'https://github.com/o/r/issues/41', url: page('courses'), strategy: 'mobile', openScanId: '2026-12-13' }],
    alerts: [{ scanId: '2026-12-10', issueNumber: 40, issueUrl: 'https://github.com/o/r/issues/40', state: 'closed' }],
    psiCalls: [
      { day: '2026-12-08', calls: 400 },
      { day: '2026-12-09', calls: 1250 },
    ],
    psiDailyQuota: 25_000,
    previousDigest: 39,
  };

  it('counts each page once per strategy by its latest result, with the change from the week before', () => {
    const body = digestBody(base, 'https://ui.test/');
    expect(body).toContain('**Scans:** 6 of 7 days finished. Not finished: 2026-12-10 (stopped).');
    expect(body).toContain('| A | mobile | 1 | 1 | -1 |');
    expect(body).toContain('| A | desktop | 1 | 0 | new |');
    expect(body).toContain('| B | mobile | 1 | 0 | +1 |');
    // Mobile rows before desktop within a group, groups in order.
    expect(body.indexOf('| A | mobile')).toBeLessThan(body.indexOf('| A | desktop'));
    expect(body.indexOf('| A | desktop')).toBeLessThan(body.indexOf('| B | mobile'));
    expect(body).toContain('Failing now, passing the week before: /courses (mobile).');
    expect(body).toContain('Passing now, failing the week before: /blog (mobile).');
    expect(body).toContain('No result in these 7 days: /blog (desktop), /courses (desktop), /zen (desktop), /zen (mobile).');
  });

  it('lists the perf issues, the late scans and the PSI calls per day, and links last week\'s digest', () => {
    const body = digestBody(base, 'https://ui.test/');
    // From last week's digest, not from Tuesday: an issue opened after it on its Monday is here (code review #2).
    expect(body).toContain('- Opened since 2026-12-07 09:01 IST: 1\n  - [#41](https://github.com/o/r/issues/41) /courses (mobile), drop on 2026-12-13');
    expect(body).toContain('- Closed since 2026-12-07 09:01 IST: none');
    expect(body).toContain('**Late scans:** 1\n\n- [#40](https://github.com/o/r/issues/40) for 2026-12-10 (closed)');
    expect(body).toContain('| 2026-12-09 | 1,250 |');
    // A day with no count is 0.
    expect(body).toContain('| 2026-12-14 | 0 |');
    expect(body).toContain('1,650 in all; the busiest day used 1,250 of the daily quota of 25,000.');
    expect(body).toContain('- Daily scan view: https://ui.test/#/scan');
    expect(body).toContain("- Last week's digest: #39, which closes as this one opens.");
  });

  it('says so when nothing was counted, there were no late scans, no results and no earlier digest', () => {
    const body = digestBody({ ...base, runs: [], items: [], alerts: [], psiCalls: null, previousDigest: null, issuesOpened: [], issuesOpen: [] }, 'https://ui.test');
    expect(body).toContain('**Scans:** 0 of 7 days finished. Not finished: 2026-12-08 (no scan)');
    expect(body).toContain('No page has a result in these 7 days or the 7 before.');
    expect(body).toContain('**Late scans:** none.');
    expect(body).toContain('**PSI calls:** not counted in these 7 days.');
    expect(body).not.toContain("Last week's digest");
  });

  it('tells a week with no PSI calls from one before the counter existed (code review #5)', () => {
    expect(digestBody({ ...base, psiCalls: [] }, 'https://ui.test')).toContain('**PSI calls:** none in these 7 days (daily quota 25,000).');
    expect(digestBody({ ...base, psiCalls: null }, 'https://ui.test')).toContain('**PSI calls:** not counted in these 7 days. The server counts them from now on');
  });
});
