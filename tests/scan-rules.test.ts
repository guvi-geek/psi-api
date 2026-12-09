/** The daily scan's rules and GitHub client, with no database (#20). */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { FileStore } from '../src/report-store.js';
import { GitHubIssues, issueClientFromEnv } from '../src/scan/github.js';
import { baselineOf, isDrop, isRecovered, issueBody, issueTitle, istDate, istTime, previousDay, type ItemMetrics } from '../src/scan/rules.js';

const day = (score: number, verdict: 'PASS' | 'FAIL' = 'PASS', reportId = `r${score}`): ItemMetrics & { reportId: string } => ({
  score,
  scoreMin: score - 3,
  scoreMax: score + 2,
  lcp: 2000 + score,
  tbt: 100,
  cls: 0.01,
  fcp: 900,
  speedIndex: 1800,
  verdict,
  reportId,
});

describe('IST dates and times', () => {
  it('is UTC+05:30 all year, so a scan day starts at 18:30 UTC', () => {
    expect(istDate(new Date('2026-12-08T18:29:00Z'))).toBe('2026-12-08');
    expect(istDate(new Date('2026-12-08T18:30:00Z'))).toBe('2026-12-09');
    expect(istTime(new Date('2026-12-08T01:30:00Z'))).toBe('07:00');
    expect(istTime(new Date('2026-06-08T01:29:00Z'))).toBe('06:59');
  });
});

describe('previousDay', () => {
  it('is the calendar day before, across a month and a year', () => {
    expect(previousDay('2026-12-08')).toBe('2026-12-07');
    expect(previousDay('2026-03-01')).toBe('2026-02-28');
    expect(previousDay('2027-01-01')).toBe('2026-12-31');
  });
});

describe('the baseline', () => {
  it('needs 3 finished days, and reads at most the last 7', () => {
    expect(baselineOf([day(90), day(80)])).toBeNull();
    const three = baselineOf([day(90), day(80), day(70)])!;
    expect(three).toMatchObject({ score: 80, days: 3, verdict: 'PASS', reportId: 'r90' });
    // Newest first: the 8th day (score 10) is outside the window.
    const eight = baselineOf([90, 91, 92, 93, 94, 95, 96, 10].map((score) => day(score)))!;
    expect(eight.score).toBe(93);
    expect(eight.days).toBe(7);
    expect(baselineOf([day(90), day(80), day(70), day(60)])!.score).toBe(75);
  });

  it('takes the verdict most baseline days had, not the newest day alone', () => {
    // One FAIL day among PASS days does not make the baseline FAIL.
    expect(baselineOf([day(88, 'FAIL'), day(92), day(92)])!.verdict).toBe('PASS');
    expect(baselineOf([day(90), day(90, 'FAIL'), day(90, 'FAIL')])!.verdict).toBe('FAIL');
    // Exactly half is not more than half.
    expect(baselineOf([day(90), day(90), day(90, 'FAIL'), day(90, 'FAIL')])!.verdict).toBe('FAIL');
  });

  it('still finds a drop the day after an unconfirmed FAIL day (review: hidden drop)', () => {
    // Earlier days 92 PASS; day D was 88 FAIL but its second run failed, so no issue opened.
    const baseline = baselineOf([day(88, 'FAIL'), ...[92, 92, 92, 92, 92, 92].map((score) => day(score))])!;
    expect(isDrop(baseline, { score: 88, verdict: 'FAIL' })).toBe(true);
  });

  it('opens no issue for an ordinary FAIL day after one lucky PASS (review: 88 to 88)', () => {
    const baseline = baselineOf([day(90), ...[88, 88, 88, 88, 88, 88].map((score) => day(score, 'FAIL'))])!;
    expect(baseline.verdict).toBe('FAIL');
    expect(isDrop(baseline, { score: 88, verdict: 'FAIL' })).toBe(false);
  });
});

describe('a drop', () => {
  const baseline = { score: 90, verdict: 'PASS' as const };
  it('is 10 or more points under the baseline', () => {
    expect(isDrop(baseline, { score: 80, verdict: 'PASS' })).toBe(true);
    expect(isDrop(baseline, { score: 80.5, verdict: 'PASS' })).toBe(false);
    expect(isDrop(baseline, { score: 95, verdict: 'PASS' })).toBe(false);
  });

  it('is the verdict turning from PASS to FAIL, whatever the score', () => {
    expect(isDrop(baseline, { score: 89, verdict: 'FAIL' })).toBe(true);
    // Already failing: a FAIL is not a new drop unless the score falls.
    expect(isDrop({ score: 60, verdict: 'FAIL' }, { score: 58, verdict: 'FAIL' })).toBe(false);
  });
});

describe('a recovery', () => {
  const baseline = { score: 90, verdict: 'PASS' as const };
  it('is back within 5 points of the baseline, stricter than not being a drop', () => {
    expect(isRecovered(baseline, { score: 85, verdict: 'PASS' })).toBe(true);
    expect(isRecovered(baseline, { score: 95, verdict: 'PASS' })).toBe(true);
    // 9 points down is not a drop, but not back at the baseline either.
    expect(isDrop(baseline, { score: 81, verdict: 'PASS' })).toBe(false);
    expect(isRecovered(baseline, { score: 81, verdict: 'PASS' })).toBe(false);
    expect(isRecovered(baseline, { score: 90, verdict: 'FAIL' })).toBe(false);
  });
});

describe('the issue text', () => {
  it('names the path, strategy and scores, and links both reports', () => {
    const baseline = baselineOf([day(92), day(90), day(91)])!;
    expect(issueTitle('https://www.guvi.in/zen-class/devops-course', 'mobile', baseline, day(71))).toBe(
      'Speed drop: /zen-class/devops-course (mobile), score 91 to 71',
    );
    expect(issueTitle('https://www.guvi.in/', 'desktop', baseline, day(70))).toBe('Speed drop: / (desktop), score 91 to 70');
    const body = issueBody({
      url: 'https://www.guvi.in/courses',
      strategy: 'mobile',
      scanId: '2026-12-08',
      baseline,
      today: day(71, 'FAIL'),
      todayReportId: 'today-id',
      confirmReportId: 'confirm-id',
      publicUrl: 'https://pagespeed.example/',
    });
    expect(body).toContain('| Score | 91 | 71 (runs 68–73) |');
    expect(body).toContain('| Verdict | PASS | FAIL |');
    for (const row of ['LCP', 'TBT', 'CLS', 'FCP', 'Speed Index']) expect(body).toContain(`| ${row} |`);
    expect(body).toContain('https://pagespeed.example/#/report/today-id');
    expect(body).toContain('https://pagespeed.example/#/report/confirm-id');
    expect(body).toContain('https://pagespeed.example/#/report/r92');
  });
});

describe('the GitHub client', () => {
  it('is off without GITHUB_ISSUES_TOKEN', () => {
    expect(issueClientFromEnv({})).toBeNull();
    expect(issueClientFromEnv({ GITHUB_ISSUES_TOKEN: '  ' })).toBeNull();
    expect(issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't' })?.repo).toBe('guvi-geek/psi-api');
    expect(issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_REPO: 'a/b' })?.repo).toBe('a/b');
    expect(() => issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_REPO: 'not a repo' })).toThrow(/owner\/name/);
  });

  it('opens with the label, opens without it when GitHub refuses the label, and never puts the token in an error', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let refuseLabel = true;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const body = JSON.parse(String(init.body));
      if (body.labels && refuseLabel) return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
      if (url.endsWith('/issues/9')) return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/a/b/issues/7' }), { status: 201 });
    }) as unknown as typeof fetch;
    const client = new GitHubIssues('secret-token', 'a/b', fetchImpl);
    expect(await client.open('t', 'b', ['perf-drop'])).toEqual({ number: 7, url: 'https://github.com/a/b/issues/7' });
    expect(calls.map((call) => JSON.parse(String(call.init.body)).labels)).toEqual([['perf-drop'], undefined]);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer secret-token');
    refuseLabel = false;
    await client.comment(7, 'back');
    expect(calls.at(-1)!.url).toBe('https://api.github.com/repos/a/b/issues/7/comments');
    const failure = await client.close(9).catch((error: Error) => error);
    expect(String(failure)).toContain('401 Bad credentials');
    expect(String(failure)).not.toContain('secret-token');
  });
});

describe('the scan routes without the scan', () => {
  it('answer 503 with the reason, and the rest of the server works', async () => {
    const app = buildServer({ store: new FileStore(), scan: null, scanOffReason: 'The daily scan is off: run npm run db:indexes.' });
    await app.ready();
    const response = await app.inject({ method: 'GET', url: '/scan' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: { code: 'SCAN_OFF', message: 'The daily scan is off: run npm run db:indexes.' } });
    expect((await app.inject({ method: 'POST', url: '/scan/run', payload: {} })).statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    await app.close();
  });
});
