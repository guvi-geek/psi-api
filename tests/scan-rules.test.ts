/** The daily scan's rules and GitHub client, with no database (#20). */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { FileStore, type ReportStore } from '../src/report-store.js';
import { DailyScan, isPermanentReadError, MAX_READ_TRIES, reportVersion } from '../src/scan/daily-scan.js';
import type { ScanItem, ScanStore } from '../src/scan/scan-store.js';
import { FIND_OPEN_MAX_PAGES, GitHubError, GitHubIssues, issueClientFromEnv, type IssueClient } from '../src/scan/github.js';
import {
  baselineOf,
  baselineSentence,
  changesLink,
  changesSection,
  judgedGood,
  dropKind,
  frozenBaseline,
  isDrop,
  isRecovered,
  issueBody,
  issueTitle,
  istDate,
  istTime,
  pauseNote,
  previousDay,
  recoveryCommentByVerdict,
  stallBody,
  stallDeadline,
  stallDue,
  stallEndComment,
  stallHoursFrom,
  stallTitle,
  recoveryCommentWithoutTable,
  sameVersion,
  scoreComparable,
  versionChangeComment,
  versionKey,
  type ItemMetrics,
} from '../src/scan/rules.js';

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

describe('a Lighthouse version change (item 6)', () => {
  const on = (version: string | null, score: number, verdict: 'PASS' | 'FAIL' = 'PASS') => ({ ...day(score, verdict), lighthouseVersion: version });
  const oldDays = [90, 91, 89, 90, 92, 90, 91].map((score) => on('13.6.0', score));

  it('pauses only the 10 point rule until the new version has 3 days', () => {
    const baseline = baselineOf(oldDays, '13.7.0')!;
    expect(baseline).toMatchObject({ lighthouseVersion: '13.7.0', scoreRule: false, versionDays: 0, verdict: 'PASS', score: 90 });
    // 15 points down on the new version, still PASS: not a drop.
    expect(isDrop(baseline, on('13.7.0', 75))).toBe(false);
    // PASS to FAIL still is.
    expect(isDrop(baseline, on('13.7.0', 75, 'FAIL'))).toBe(true);
  });

  it('compares scores again once 3 days exist on the new version, against those days only', () => {
    const history = [on('13.7.0', 76), on('13.7.0', 78), on('13.7.0', 77), ...oldDays];
    const baseline = baselineOf(history, '13.7.0')!;
    expect(baseline).toMatchObject({ scoreRule: true, versionDays: 3, score: 77, days: 7 });
    expect(isDrop(baseline, on('13.7.0', 66))).toBe(true);
    expect(isDrop(baseline, on('13.7.0', 70))).toBe(false);
  });

  it('keeps the old behaviour when a version is not known', () => {
    // A day PSI did not name: every day counts, as before versions were stored.
    expect(baselineOf(oldDays, null)).toMatchObject({ scoreRule: true, lighthouseVersion: null });
    // A baseline saved before this change (no version, no scoreRule) compares scores as before.
    expect(isDrop({ score: 90, verdict: 'PASS' }, on('13.7.0', 80))).toBe(true);
  });

  it('does not let days of unknown version switch the 10 point rule on for a known version (review 3 #5)', () => {
    // 5 days whose reports are gone (version unknown) and 2 on 13.6: today on 13.7 has no day known to be on it.
    const history = [on(null, 90), on(null, 91), on(null, 89), on(null, 90), on(null, 92), on('13.6.0', 90), on('13.6.0', 91)];
    const baseline = baselineOf(history, '13.7.0')!;
    expect(baseline).toMatchObject({ scoreRule: false, versionDays: 0, verdict: 'PASS' });
    expect(isDrop(baseline, on('13.7.0', 75))).toBe(false);
    expect(isDrop(baseline, on('13.7.0', 75, 'FAIL'))).toBe(true);
    // Unknown days still count for the verdict.
    expect(baselineOf([on(null, 90, 'FAIL'), on(null, 90, 'FAIL'), on('13.7.0', 90)], '13.7.0')!.verdict).toBe('FAIL');
  });

  it('does not compare an open issue baseline of unknown version with a day on a known version (verify A)', () => {
    // A legacy issue baseline: no version (report gone or unreadable at the fill), no scoreRule.
    const legacy = { score: 70, verdict: 'PASS' as const, lighthouseVersion: null };
    const frozen = frozenBaseline(legacy);
    expect(frozen.lighthouseVersion).toBe('unknown');
    // A new version scores 8 higher by itself: not a recovery, and not compared by score at all.
    expect(scoreComparable(frozen, on('13.7.0', 78))).toBe(false);
    expect(isRecovered(frozen, on('13.7.0', 78), 'score')).toBeNull();
    expect(isRecovered(frozen, on('13.7.0', 78), null)).toBeNull();
    // An issue opened by the verdict is still judged by it.
    expect(isRecovered(frozen, on('13.7.0', 78), 'verdict')).toBe(true);
    expect(isDrop(frozen, on('13.7.0', 40))).toBe(false);
    // A day PSI named no version for is compared as before.
    expect(scoreComparable(frozen, on(null, 78))).toBe(true);
    // A known baseline is left as it is.
    const known = baselineOf(oldDays, '13.6.0')!;
    expect(frozenBaseline(known)).toBe(known);
    // The wording says "unknown", not "Lighthouse unknown".
    expect(pauseNote(frozen, on('13.7.0', 78))).toContain('the baseline is on an unknown Lighthouse version');
  });

  it('says which days the baseline score and verdict come from when they differ (review 5 #4)', () => {
    // 7 baseline days, 3 on 13.7.0: the score is from those 3, the verdict from all 7.
    const history = [on('13.7.0', 76), on('13.7.0', 78), on('13.7.0', 77), ...oldDays.slice(0, 4)];
    const sentence = baselineSentence(baselineOf(history, '13.7.0')!);
    expect(sentence).toContain('the score is the median of the last 3 scanned days on Lighthouse 13.7.0');
    expect(sentence).toContain('most of the last 7 scanned days had');
    // All on one version, or the rule paused (score from every day): the plain sentence.
    expect(baselineSentence(baselineOf(oldDays, '13.6.0')!)).toBe('Baseline: the median of the last 7 scanned days. Each day is the median of 10 PSI runs.');
    expect(baselineSentence(baselineOf(oldDays, '13.7.0')!)).toBe('Baseline: the median of the last 7 scanned days. Each day is the median of 10 PSI runs.');
    // A baseline saved before versions were stored.
    expect(baselineSentence({ days: 5 })).toBe('Baseline: the median of the last 5 scanned days. Each day is the median of 10 PSI runs.');
  });

  it('words the version comment for a baseline of unknown version without promising days back on it (review 5 #2)', () => {
    for (const baseline of [{ lighthouseVersion: null }, { lighthouseVersion: 'unknown' }]) {
      const comment = versionChangeComment(baseline, '13.7.0');
      expect(comment).toContain("the Lighthouse version of this issue's baseline is not known");
      expect(comment).toContain('this issue does not close by itself');
      expect(comment).not.toContain("Days back on the baseline's version");
      expect(comment).not.toContain('Lighthouse unknown');
    }
    expect(versionChangeComment({ lighthouseVersion: '13.6.0' }, '13.7.0')).toContain("Days back on the baseline's version are judged as before");
  });

  it('words a recovery judged by the verdict alone without a score table, for each reason (verify 5 #5)', () => {
    // Good days on 13.7.0 against a baseline on 13.6.0.
    const other = recoveryCommentByVerdict(baselineOf(oldDays, '13.6.0')!, on('13.7.0', 60), '2026-12-12', 'https://ui.test/#/report/r');
    expect(other).toContain('PASS again for 2 days in a row on Lighthouse 13.7.0 (latest: 2026-12-12). Closing.');
    expect(other).toContain('The baseline is on Lighthouse 13.6.0, and scores do not compare across versions');
    expect(other).not.toContain('| Score |');
    expect(other).toContain('- Latest report: https://ui.test/#/report/r');
    // A baseline built while the 10 point rule was paused, on the same version.
    const paused = recoveryCommentByVerdict(baselineOf(oldDays, '13.7.0')!, on('13.7.0', 60), '2026-12-12', 'https://ui.test/#/report/r');
    expect(paused).toContain('The baseline was built while Lighthouse 13.7.0 had fewer than 3 scan days, so its score is not compared');
    expect(paused).not.toContain('across versions');
  });

  it('closes on a day that was not judged with a recovery comment that has no table (review 5 #3)', () => {
    expect(recoveryCommentWithoutTable('2026-12-09')).toBe('Back at the baseline for 2 days in a row (latest: 2026-12-09). Closing.');
    expect(recoveryCommentWithoutTable(null)).toBe('Back at the baseline for 2 days in a row. Closing.');
    // An issue baseline the fill has not reached yet is left as it is, not made "unknown" (review 5 #1).
    const unfilled = { score: 70, verdict: 'PASS' as const };
    expect(frozenBaseline(unfilled)).toBe(unfilled);
  });

  it('links the baseline report from a day on the version the score comes from (review 3 #6)', () => {
    const history = [{ ...on('13.6.0', 60), reportId: 'r-old' }, on('13.7.0', 90), on('13.7.0', 91), { ...on('13.7.0', 89), reportId: 'r-x' }];
    expect(baselineOf(history, '13.7.0')).toMatchObject({ scoreRule: true, reportId: 'r90' });
    // Paused: the score is from every day, so the newest day is linked.
    expect(baselineOf(history, '14.0.0')).toMatchObject({ scoreRule: false, reportId: 'r-old' });
  });

  it('across versions, judges only an issue the verdict opened, by the verdict; a score issue waits (review #1)', () => {
    const pass = baselineOf(oldDays, '13.6.0')!;
    // Opened by PASS to FAIL: PASS again is good, FAIL is not.
    expect(isRecovered(pass, on('13.7.0', 60), 'verdict')).toBe(true);
    expect(isRecovered(pass, on('13.7.0', 95, 'FAIL'), 'verdict')).toBe(false);
    // Opened by the score while the page still passed: a PASS day says nothing, so the day counts neither way.
    expect(isRecovered(pass, on('13.7.0', 75), 'score')).toBeNull();
    // Unknown kind (an issue opened before kinds were stored): waits, as a score issue does.
    expect(isRecovered(pass, on('13.7.0', 75))).toBeNull();
    // FAIL turning up still resets the count whatever opened it.
    expect(isRecovered(pass, on('13.7.0', 95, 'FAIL'), 'score')).toBe(false);
    const fail = baselineOf(oldDays.map((d) => ({ ...d, verdict: 'FAIL' as const })), '13.6.0')!;
    expect(isRecovered(fail, on('13.7.0', 95, 'FAIL'), 'score')).toBeNull();
    // Same version: the score decides, as before, whatever opened it.
    expect(isRecovered(pass, on('13.6.0', 75), 'score')).toBe(false);
    expect(isRecovered(pass, on('13.6.0', 88), 'score')).toBe(true);
    expect(isRecovered(fail, on('13.6.0', 80, 'FAIL'))).toBe(false);
    const comment = versionChangeComment(pass, '13.7.0');
    expect(comment).toContain('Lighthouse 13.7.0');
    expect(comment).toContain('Lighthouse 13.6.0');
    expect(comment).not.toContain('already FAIL');
  });

  it('records a drop as a verdict drop only when both runs turned from PASS to FAIL and the score did not also fall', () => {
    const pass = baselineOf(oldDays, '13.6.0')!; // score 90, PASS
    expect(dropKind(pass, [on('13.6.0', 85, 'FAIL'), on('13.6.0', 86, 'FAIL')])).toBe('verdict');
    expect(dropKind(pass, [on('13.6.0', 85, 'FAIL'), on('13.6.0', 86)])).toBe('score');
    expect(dropKind(pass, [on('13.6.0', 75), on('13.6.0', 76)])).toBe('score');
    expect(dropKind({ ...pass, verdict: 'FAIL' }, [on('13.6.0', 85, 'FAIL'), on('13.6.0', 86, 'FAIL')])).toBe('score');
    // Review 2 #2: 90 PASS to 50 FAIL is a score drop too, so passing again at 60 after an update is not "fixed".
    expect(dropKind(pass, [on('13.6.0', 50, 'FAIL'), on('13.6.0', 52, 'FAIL')])).toBe('score');
    // With the 10 point rule paused (new version), only the verdict could have opened it.
    expect(dropKind(baselineOf(oldDays, '13.7.0')!, [on('13.7.0', 50, 'FAIL'), on('13.7.0', 52, 'FAIL')])).toBe('verdict');
  });

  it('treats only a major or minor change as a new Lighthouse version, not a patch (review 2 #1)', () => {
    expect(versionKey('13.7.0')).toBe('13.7');
    expect(versionKey('13.7.1')).toBe('13.7');
    expect(versionKey('weird')).toBe('weird');
    expect(sameVersion('13.7.0', '13.7.1')).toBe(true);
    expect(sameVersion('13.6.0', '13.7.0')).toBe(false);
    expect(sameVersion('12.7.0', '13.7.0')).toBe(false);
    // A patch release keeps the 10 point rule on: 3 days on 13.7.0 are 3 days on 13.7.1.
    const history = [on('13.7.0', 90), on('13.7.0', 91), on('13.7.0', 89)];
    const baseline = baselineOf(history, '13.7.1')!;
    expect(baseline).toMatchObject({ scoreRule: true, versionDays: 3 });
    expect(isDrop(baseline, on('13.7.1', 75))).toBe(true);
  });

  it('titles a drop by the verdict when scores cannot be compared, by the score when they can (review #2)', () => {
    expect(issueTitle('https://www.guvi.in/x', 'mobile', baselineOf(oldDays, '13.7.0')!, on('13.7.0', 85, 'FAIL'))).toBe(
      'Speed drop: /x (mobile), PASS to FAIL on Lighthouse 13.7.0',
    );
    expect(issueTitle('https://www.guvi.in/x', 'mobile', baselineOf(oldDays, '13.6.0')!, on('13.6.0', 70, 'FAIL'))).toBe(
      'Speed drop: /x (mobile), score 90 to 70',
    );
  });

  it('names the version in the issue, and says why the 10 point rule is off in each case (review #3)', () => {
    const options = { url: 'https://www.guvi.in/', strategy: 'mobile' as const, scanId: '2026-12-10', todayReportId: 't', confirmReportId: 'c', publicUrl: 'https://ui.test' };
    const on13 = issueBody({ ...options, baseline: baselineOf(oldDays, '13.6.0')!, today: on('13.6.0', 70, 'FAIL') });
    expect(on13).toContain('Measured on Lighthouse 13.6.0.');
    expect(on13).not.toContain('paused');
    // Too few days on the new version.
    const paused = issueBody({ ...options, baseline: baselineOf(oldDays, '13.7.0')!, today: on('13.7.0', 70, 'FAIL') });
    expect(paused).toContain('Measured on Lighthouse 13.7.0.');
    expect(paused).toContain('This baseline was built when Lighthouse 13.7.0 had 0 scan days (fewer than 3), so the 10 point rule does not compare against it');
    // Worded for an open issue's frozen baseline too, which keeps it until the issue closes: no promise of when it ends (verify B).
    expect(paused).not.toContain('until');
    // A full baseline on 13.6.0 and a day on 13.7.0 (a second run PSI served on the new version): no "only 7 days".
    const other = issueBody({ ...options, baseline: baselineOf(oldDays, '13.6.0')!, today: on('13.7.0', 70, 'FAIL') });
    expect(other).toContain('This day is on Lighthouse 13.7.0 and the baseline is on Lighthouse 13.6.0');
    expect(other).not.toContain('only 7 days');
    expect(pauseNote(baselineOf(oldDays, '13.6.0')!, on('13.6.0', 70))).toBeNull();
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

describe('the start-up version fill (review 2 #3)', () => {
  it('holds back judging a day until the fill has finished', async () => {
    const calls: string[] = [];
    // A store that only records which call came first: record() reads the open issue before anything else.
    const store = new Proxy({}, { get: (_target, name) => async () => (calls.push(String(name)), name === 'history' ? [] : null) }) as unknown as ScanStore;
    const scan = new DailyScan({ store, reports: {} as ReportStore, issues: null, publicUrl: 'https://ui.test', log: { info() {}, warn() {} } });
    let finishFill!: () => void;
    (scan as unknown as { firstFill: Promise<void> }).firstFill = new Promise<void>((resolve) => (finishFill = resolve));
    const item = { kind: 'scan', scanId: '2026-12-10', url: 'https://www.guvi.in/', strategy: 'mobile', order: 0 } as ScanItem;
    const recording = scan.record(item, { reportId: 'r', metrics: { ...day(80), lighthouseVersion: '13.7.0' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
    finishFill();
    await recording;
    expect(calls[0]).toBe('openIssue');
  });

  it('passes over an unreadable report without writing null, and tries the fill again on the next tick (review 3 #1, #2)', async () => {
    const written: Array<[string, string | null]> = [];
    let reads = 0;
    const items = [
      { _id: 'a', reportId: 'ok' },
      { _id: 'b', reportId: 'broken' },
      { _id: 'c', reportId: 'gone' },
    ];
    const store = {
      settings: async () => ({ enabled: false, timeIst: '07:00' }),
      // The flow is off in these tests: the tick looks once a day for late-scan alerts left open.
      openAlerts: async () => [],
      run: async () => null,
      digest: async () => null,
      activeScanId: async () => null,
      // Paged by id: only items after the last one seen, and only those still unfilled.
      itemsWithoutVersion: async (_limit: number, after?: string) =>
        items.filter((item) => (!after || item._id > after) && !written.some(([id]) => id === item._id)),
      setItemVersion: async (id: string, version: string | null) => void written.push([id, version]),
      issuesWithoutVersion: async () => [],
    } as unknown as ScanStore;
    const reports = {
      loadReport: async (id: string) => {
        reads++;
        if (id === 'broken' && reads < 4) throw new Error('connection dropped');
        return id === 'gone' ? null : { lighthouseVersion: '13.7.0' };
      },
    } as unknown as ReportStore;
    const warnings: string[] = [];
    const scan = new DailyScan({ store, reports, issues: null, publicUrl: 'https://ui.test', log: { info() {}, warn: (m: string) => void warnings.push(m) } });
    scan.wake = () => undefined;
    scan.start();
    scan.stop();
    await (scan as unknown as { lastFill: Promise<void> }).lastFill;
    // The unreadable one is left unfilled (not null), the rest filled; a missing report is null.
    expect(written).toEqual([
      ['a', '13.7.0'],
      ['c', null],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('1 saved report could not be read');
    // The next tick tries again, and the report reads this time.
    await scan.tick();
    await (scan as unknown as { lastFill: Promise<void> }).lastFill;
    expect(written).toContainEqual(['b', '13.7.0']);
    // Done: a later tick starts no fill.
    const before = reads;
    await scan.tick();
    await (scan as unknown as { lastFill: Promise<void> }).lastFill;
    expect(reads).toBe(before);
  });

  it('fills a report that can never be read as unknown at once, instead of retrying it every minute (verify D)', async () => {
    const written: Array<[string, string | null]> = [];
    let reads = 0;
    const items = [
      { _id: 'a', reportId: 'corrupt' },
      { _id: 'b', reportId: 'bad/id' },
    ];
    const store = {
      settings: async () => ({ enabled: false, timeIst: '07:00' }),
      // The flow is off in these tests: the tick looks once a day for late-scan alerts left open.
      openAlerts: async () => [],
      run: async () => null,
      digest: async () => null,
      activeScanId: async () => null,
      itemsWithoutVersion: async (_limit: number, after?: string) =>
        items.filter((item) => (!after || item._id > after) && !written.some(([id]) => id === item._id)),
      setItemVersion: async (id: string, version: string | null) => void written.push([id, version]),
      issuesWithoutVersion: async () => [],
    } as unknown as ScanStore;
    const reports = {
      loadReport: async (id: string) => {
        reads++;
        // As the MongoDB store fails on a truncated report, and the file store on a bad id.
        if (id === 'corrupt') return JSON.parse('{"lighthouseVersion": "13.');
        throw new Error(`invalid reportId: ${id}`);
      },
    } as unknown as ReportStore;
    const warnings: string[] = [];
    const scan = new DailyScan({ store, reports, issues: null, publicUrl: 'https://ui.test', log: { info() {}, warn: (m: string) => void warnings.push(m) } });
    scan.wake = () => undefined;
    scan.start();
    scan.stop();
    await (scan as unknown as { lastFill: Promise<void> }).lastFill;
    expect(written).toEqual([
      ['a', null],
      ['b', null],
    ]);
    expect(warnings).toEqual([expect.stringContaining('2 saved reports could not be read (corrupt, a bad id, or failing 5 times in a row)')]);
    // Finished: the next tick does not read them again.
    await scan.tick();
    await (scan as unknown as { lastFill: Promise<void> }).lastFill;
    expect(reads).toBe(2);
  });

  it("files a day under its median run's Lighthouse version, not the first run's (review 4 #3)", () => {
    // A rollout day: run 1 on 13.6.0, the median run (whose score is the day's) on 13.7.0.
    expect(reportVersion({ lighthouseVersion: '13.6.0', environment: { lighthouseVersion: '13.7.0' } })).toBe('13.7.0');
    // A report saved before the median run's environment was stored: the report's own version.
    expect(reportVersion({ lighthouseVersion: '13.6.0' })).toBe('13.6.0');
    // "unknown" from PSI is not a version, at either level.
    expect(reportVersion({ lighthouseVersion: '13.6.0', environment: { lighthouseVersion: 'unknown' } })).toBe('13.6.0');
    expect(reportVersion({ lighthouseVersion: 'unknown', environment: { lighthouseVersion: 'unknown' } })).toBeNull();
  });

  it('tells a read error no retry can fix from one that may pass', () => {
    expect(isPermanentReadError(new SyntaxError('Unexpected end of JSON input'))).toBe(true);
    expect(isPermanentReadError(new Error('invalid reportId: a/b'))).toBe(true);
    expect(isPermanentReadError(new Error('connection 3 to 127.0.0.1:27017 closed'))).toBe(false);
    expect(isPermanentReadError('timeout')).toBe(false);
  });

  /** A fake store for the fill alone, and a DailyScan on a clock the test moves. */
  function fillRig(loadReport: (id: string) => Promise<unknown>) {
    const written: Array<[string, string | null]> = [];
    const items = [{ _id: 'a', reportId: 'r-a' }];
    const store = {
      settings: async () => ({ enabled: false, timeIst: '07:00' }),
      // The flow is off in these tests: the tick looks once a day for late-scan alerts left open.
      openAlerts: async () => [],
      run: async () => null,
      digest: async () => null,
      activeScanId: async () => null,
      itemsWithoutVersion: async (_limit: number, after?: string) =>
        items.filter((item) => (!after || item._id > after) && !written.some(([id]) => id === item._id)),
      setItemVersion: async (id: string, version: string | null) => void written.push([id, version]),
      issuesWithoutVersion: async () => [],
      // record() reads these; a day with no open issue and no history is enough.
      openIssue: async () => null,
      history: async () => [],
      finishItem: async () => true,
    } as unknown as ScanStore;
    let clock = new Date('2026-12-10T02:00:00Z');
    const scan = new DailyScan({
      store,
      reports: { loadReport } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log: { info() {}, warn() {} },
      now: () => clock,
    });
    scan.wake = () => undefined;
    const fields = scan as unknown as { firstFill: Promise<void>; lastFill: Promise<void> };
    return { scan, written, items, fields, setClock: (next: Date) => (clock = next) };
  }

  it("does not hold up a save for a retry pass, only for the first one (review 5 #6)", async () => {
    let pass = 0;
    let releaseRetry!: () => void;
    const { scan, fields } = fillRig(async () => {
      pass++;
      if (pass === 1) throw new Error('connection dropped');
      // The retry hangs until the test lets it go.
      await new Promise<void>((resolve) => (releaseRetry = resolve));
      return { lighthouseVersion: '13.7.0' };
    });
    scan.start();
    scan.stop();
    await fields.firstFill;
    await scan.tick(); // starts the retry, which hangs
    const item = { kind: 'scan', scanId: '2026-12-10', url: 'https://www.guvi.in/', strategy: 'mobile', order: 0 } as ScanItem;
    let saved = false;
    const recording = scan.record(item, { reportId: 'r', metrics: { ...day(80), lighthouseVersion: '13.7.0' } }).then(() => (saved = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saved).toBe(true);
    releaseRetry();
    await recording;
    await fields.lastFill;
  });

  it(`gives up on a report that keeps failing after ${MAX_READ_TRIES} passes, and fills its day as unknown (review 5 #6)`, async () => {
    let reads = 0;
    const { scan, written, fields } = fillRig(async () => {
      reads++;
      throw new Error('connection dropped');
    });
    scan.start();
    scan.stop();
    await fields.lastFill;
    for (let pass = 2; pass <= MAX_READ_TRIES; pass++) {
      expect(written).toEqual([]);
      await scan.tick();
      await fields.lastFill;
    }
    expect(reads).toBe(MAX_READ_TRIES);
    expect(written).toEqual([['a', null]]);
    // Done: no further passes today.
    await scan.tick();
    await fields.lastFill;
    expect(reads).toBe(MAX_READ_TRIES);
  });

  it('leaves an issue unfilled while the day it opened on is not filled yet, instead of writing "not known" (verify 5 #1)', async () => {
    const issueWrites: Array<string | null> = [];
    let openDay: string | null | undefined = undefined; // the opening day's item: not filled yet
    const store = {
      settings: async () => ({ enabled: false, timeIst: '07:00' }),
      // The flow is off in these tests: the tick looks once a day for late-scan alerts left open.
      openAlerts: async () => [],
      run: async () => null,
      digest: async () => null,
      activeScanId: async () => null,
      itemsWithoutVersion: async () => [],
      // A legacy issue: no version field on its baseline yet, and its baseline report is gone.
      issuesWithoutVersion: async () =>
        issueWrites.length ? [] : [{ _id: 'i', url: 'https://www.guvi.in/', strategy: 'mobile', openScanId: '2026-12-08', baseline: { reportId: 'gone' } }],
      setIssueVersion: async (_id: string, version: string | null) => void issueWrites.push(version),
      scanItemVersion: async () => openDay,
    } as unknown as ScanStore;
    const warnings: string[] = [];
    const scan = new DailyScan({
      store,
      reports: { loadReport: async () => null } as unknown as ReportStore,
      issues: null,
      publicUrl: 'https://ui.test',
      log: { info() {}, warn: (m: string) => void warnings.push(m) },
    });
    scan.wake = () => undefined;
    const fields = scan as unknown as { lastFill: Promise<void> };
    scan.start();
    scan.stop();
    await fields.lastFill;
    // Not written as null: the pass fails instead, so the next tick tries again.
    expect(issueWrites).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('could not fill Lighthouse versions')]);
    // The opening day is filled meanwhile: the next pass takes its version.
    openDay = '13.6.0';
    await scan.tick();
    await fields.lastFill;
    expect(issueWrites).toEqual(['13.6.0']);
  });

  it('writes "not known" for an issue only when neither its report nor its opening day gives a version', async () => {
    const issueWrites: Array<string | null> = [];
    const store = {
      settings: async () => ({ enabled: false, timeIst: '07:00' }),
      // The flow is off in these tests: the tick looks once a day for late-scan alerts left open.
      openAlerts: async () => [],
      run: async () => null,
      digest: async () => null,
      activeScanId: async () => null,
      itemsWithoutVersion: async () => [],
      issuesWithoutVersion: async () =>
        issueWrites.length ? [] : [{ _id: 'i', url: 'https://www.guvi.in/', strategy: 'mobile', openScanId: '2026-12-08', baseline: { reportId: 'gone' } }],
      setIssueVersion: async (_id: string, version: string | null) => void issueWrites.push(version),
      // The opening day is filled, and PSI named no version for it.
      scanItemVersion: async () => null,
    } as unknown as ScanStore;
    const scan = new DailyScan({ store, reports: { loadReport: async () => null } as unknown as ReportStore, issues: null, publicUrl: 'https://ui.test', log: { info() {}, warn() {} } });
    expect(await scan.fillVersions()).toBe(1);
    expect(issueWrites).toEqual([null]);
  });

  it('runs one more fill pass on a new day, for days saved without a version since (review 5 #5)', async () => {
    const { scan, written, items, fields, setClock } = fillRig(async () => ({ lighthouseVersion: '13.7.0' }));
    scan.start();
    scan.stop();
    await fields.lastFill;
    expect(written).toEqual([['a', '13.7.0']]);
    // A process on older code saves a day without a version; the same day, no pass runs.
    items.push({ _id: 'b', reportId: 'r-b' });
    await scan.tick();
    await fields.lastFill;
    expect(written).toHaveLength(1);
    // The next India day, one pass fills it.
    setClock(new Date('2026-12-11T02:00:00Z'));
    await scan.tick();
    await fields.lastFill;
    expect(written).toEqual([
      ['a', '13.7.0'],
      ['b', '13.7.0'],
    ]);
  });
});

describe('the late-scan alert (item 4)', () => {
  // 07:00 IST is 01:30 UTC.
  it('puts the deadline at the scan time plus the hours, in India time', () => {
    expect(stallDeadline('2026-12-10', '07:00', 3).toISOString()).toBe('2026-12-10T04:30:00.000Z');
    expect(stallDeadline('2026-12-10', '22:30', 3).toISOString()).toBe('2026-12-10T20:00:00.000Z'); // 01:30 IST on 11 Dec
  });

  it("checks today's scan once its deadline is past, and yesterday's while a late deadline crosses midnight", () => {
    // 09:59 IST: today's deadline (10:00) not reached, so yesterday's is still the one to check. The windows
    // follow each other with no gap: each runs from one day's deadline to the next day's.
    expect(stallDue(new Date('2026-12-10T04:29:00Z'), '07:00', 3)).toBe('2026-12-09');
    expect(stallDue(new Date('2026-12-10T04:30:00Z'), '07:00', 3)).toBe('2026-12-10');
    expect(stallDue(new Date('2026-12-11T01:00:00Z'), '07:00', 3)).toBe('2026-12-10'); // 06:30 IST next day
    // Scan time 22:30 IST: the deadline is 01:30 IST the next day, and that day's own deadline is far off.
    expect(stallDue(new Date('2026-12-10T21:00:00Z'), '22:30', 3)).toBe('2026-12-10'); // 02:30 IST on 11 Dec
    // 00:30 IST on 11 Dec: 10 Dec's deadline (01:30 on 11 Dec) not reached, so 9 Dec's window is still open.
    expect(stallDue(new Date('2026-12-10T19:00:00Z'), '22:30', 3)).toBe('2026-12-09');
    // The widest case: at 00:30 IST on 12 Dec, with a 23:59 scan time and 23 or more hours, 11 Dec's deadline
    // (late on 12 Dec) is not reached, so the open window is 10 Dec's: the day before yesterday.
    expect(stallDue(new Date('2026-12-11T19:00:00Z'), '23:59', 23)).toBe('2026-12-10');
    expect(stallDue(new Date('2026-12-11T19:00:00Z'), '23:59', 23.9)).toBe('2026-12-10');
    // No gap anywhere: every minute of two days falls in exactly one day's window.
    for (const [time, hours] of [['07:00', 3], ['22:30', 3], ['23:59', 23.9], ['00:00', 0.5]] as const) {
      for (let minute = 0; minute < 2 * 24 * 60; minute++) {
        expect(stallDue(new Date(Date.parse('2026-12-10T00:00:00Z') + minute * 60_000), time, hours)).not.toBeNull();
      }
    }
  });

  it('reads SCAN_ALERT_AFTER_HOURS, falling back to 3 with a warning for a bad value', () => {
    expect(stallHoursFrom(undefined)).toEqual({ hours: 3, warning: null });
    expect(stallHoursFrom(' ')).toEqual({ hours: 3, warning: null });
    expect(stallHoursFrom('1.5')).toEqual({ hours: 1.5, warning: null });
    for (const bad of ['0', '24', '-2', 'three']) expect(stallHoursFrom(bad)).toMatchObject({ hours: 3, warning: expect.stringContaining('SCAN_ALERT_AFTER_HOURS') });
  });

  it('says how far the scan got, or that it did not start, and how it ended', () => {
    const stuck = {
      scanId: '2026-12-10',
      timeIst: '07:00',
      hours: 3,
      run: { total: 50, done: 20, failed: 2, waiting: 28, trigger: 'schedule' as const, startedAt: new Date('2026-12-10T01:30:00Z') },
      oldestRunning: { url: 'https://www.guvi.in/', strategy: 'mobile', startedAt: new Date('2026-12-10T02:00:00Z'), leaseUntil: new Date('2026-12-10T02:10:00Z') },
    };
    expect(stallTitle(stuck)).toBe('Daily scan late: 2026-12-10 stuck at 22 of 50 items');
    const body = stallBody(stuck, 'https://ui.test/');
    expect(body).toContain('was not done by 2026-12-10 10:00 IST, 3 hours later');
    // A run that started late is named by its own deadline (PR #25 review).
    const late = { ...stuck, deadline: { at: new Date('2026-12-10T06:30:00Z'), from: 'start' as const } };
    expect(stallBody(late, 'https://ui.test')).toContain('was not done by 2026-12-10 12:00 IST, 3 hours after it started.');
    expect(stallBody({ ...late, deadline: { ...late.deadline, from: 'switchOn' as const } }, 'https://ui.test')).toContain('3 hours after the scan was switched on.');
    expect(body).toContain('has 20 of 50 items done, 2 failed, 28 still queued or running');
    expect(body).toContain('Running longest: https://www.guvi.in/ (mobile), since 2026-12-10 07:30 IST, lease until 2026-12-10 07:40 IST');
    expect(body).toContain('- Daily scan view: https://ui.test/#/scan');
    expect(body).toContain('The server cannot report its own downtime');
    // Every daily item has its result and only second runs hold the scan open (review #6): not "stuck at 50 of 50".
    const onSecondRuns = {
      ...stuck,
      run: { ...stuck.run, done: 48, failed: 2, waiting: 0, secondRuns: 1 },
      oldestRunning: { ...stuck.oldestRunning, kind: 'confirm' as const },
    };
    expect(stallTitle(onSecondRuns)).toBe('Daily scan late: 2026-12-10 waiting on 1 second run');
    expect(stallBody(onSecondRuns, 'https://ui.test')).toContain('1 second run of a drop (same-day confirmation) still queued or running');
    expect(stallBody(onSecondRuns, 'https://ui.test')).toContain('Running longest: https://www.guvi.in/ (mobile, second run)');
    // Daily items still waiting too: the count of items stays the title.
    expect(stallTitle({ ...onSecondRuns, run: { ...onSecondRuns.run, done: 40, waiting: 8 } })).toBe('Daily scan late: 2026-12-10 stuck at 42 of 50 items');
    const none = { ...stuck, run: null, oldestRunning: null };
    expect(stallTitle(none)).toBe('Daily scan late: 2026-12-10 did not start');
    expect(stallBody(none, 'https://ui.test')).toContain('No scan was started that day');
    expect(stallEndComment('2026-12-10', { status: 'done', finishedAt: new Date('2026-12-10T05:15:00Z'), done: 48, failed: 2 })).toBe(
      'The scan for 2026-12-10 finished at 2026-12-10 10:45 IST: 48 done, 2 failed. Closing.',
    );
    expect(stallEndComment('2026-12-10', { status: 'stopped', finishedAt: null, done: 0, failed: 0 })).toContain('was stopped');
    expect(stallEndComment('2026-12-10', null)).toBe("No scan ran for 2026-12-10. Closing; the next day's scan starts at its scan time.");
  });
});

describe('the issue owner and the changes window (item 1)', () => {
  it('reads the owner and the website repository from the host settings, all optional', () => {
    const client = issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't' })!;
    // Not set: no assignee, and the qwik-guvi main default, as before these settings existed.
    expect(client.assignee).toBeNull();
    expect(client.changes).toEqual({ repo: 'guvi-geek/qwik-guvi', branch: 'main' });
    const set = issueClientFromEnv({
      GITHUB_ISSUES_TOKEN: 't',
      GITHUB_ISSUES_ASSIGNEE: ' @Some-Owner ',
      GITHUB_CHANGES_REPO: 'guvi-geek/site',
      GITHUB_CHANGES_BRANCH: 'release/2026',
    })!;
    expect(set.assignee).toBe('Some-Owner');
    expect(set.changes).toEqual({ repo: 'guvi-geek/site', branch: 'release/2026' });
    expect(issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_ASSIGNEE: '' })!.assignee).toBeNull();
  });

  it('says why the issue flow is off: a missing token, or the real reason a bad repo gives (PR #24 review)', () => {
    const scan = (options: { issues?: IssueClient | null; issuesOffReason?: string }) =>
      new DailyScan({ store: {} as ScanStore, reports: {} as ReportStore, issues: null, publicUrl: 'https://ui.test', log: { info() {}, warn() {} }, ...options });
    expect(scan({}).issuesOffReason).toBe('GITHUB_ISSUES_TOKEN is not set');
    // The server passes the error a malformed GITHUB_ISSUES_REPO gave: that is what the log and the Settings panel show.
    let repoError = '';
    try {
      issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_REPO: 'not a repo' });
    } catch (error) {
      repoError = (error as Error).message;
    }
    expect(scan({ issuesOffReason: repoError }).issuesOffReason).toBe('GITHUB_ISSUES_REPO must be owner/name, not "not a repo"');
    // The flow on: no reason.
    expect(scan({ issues: issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't' }) }).issuesOffReason).toBeNull();
  });

  it('warns about a bad optional setting and uses its default, so drop issues still open (PR #24 review)', () => {
    for (const [name, value, message, expected] of [
      ['GITHUB_ISSUES_ASSIGNEE', 'owner@guvi.in', /GITHUB_ISSUES_ASSIGNEE must be a GitHub login, not "owner@guvi.in": drop issues open without an owner/, { assignee: null }],
      ['GITHUB_ISSUES_ASSIGNEE', 'two words', /GITHUB_ISSUES_ASSIGNEE must be a GitHub login/, { assignee: null }],
      ['GITHUB_ISSUES_ASSIGNEE', 'bad--login', /GITHUB_ISSUES_ASSIGNEE/, { assignee: null }],
      ['GITHUB_CHANGES_REPO', 'not a repo', /GITHUB_CHANGES_REPO must be owner\/name, not "not a repo": the commit link uses guvi-geek\/qwik-guvi/, { changes: { repo: 'guvi-geek/qwik-guvi', branch: 'main' } }],
      ['GITHUB_CHANGES_BRANCH', 'a b', /GITHUB_CHANGES_BRANCH must be a branch name, not "a b": the commit link uses main/, { changes: { repo: 'guvi-geek/qwik-guvi', branch: 'main' } }],
      ['GITHUB_CHANGES_BRANCH', '../x', /GITHUB_CHANGES_BRANCH/, { changes: { repo: 'guvi-geek/qwik-guvi', branch: 'main' } }],
    ] as const) {
      const warnings: string[] = [];
      const client = issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', [name]: value }, fetch, (warning) => warnings.push(warning));
      // The client is still made: the issue flow stays on, with the default for that one setting.
      expect(client).not.toBeNull();
      expect(client).toMatchObject({ repo: 'guvi-geek/psi-api', ...expected });
      expect(warnings).toEqual([expect.stringMatching(message)]);
    }
    // One bad setting does not throw away the good ones.
    const mixed = issueClientFromEnv(
      { GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_ASSIGNEE: 'G-Jagadeesan', GITHUB_CHANGES_REPO: 'guvi-geek/site', GITHUB_CHANGES_BRANCH: 'a b' },
      fetch,
      () => undefined,
    )!;
    expect(mixed).toMatchObject({ assignee: 'G-Jagadeesan', changes: { repo: 'guvi-geek/site', branch: 'main' } });
    // Good values give no warning; without a callback a bad one is quiet, never a throw.
    const none: string[] = [];
    issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_ASSIGNEE: 'G-Jagadeesan' }, fetch, (warning) => none.push(warning));
    expect(none).toEqual([]);
    expect(() => issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_ASSIGNEE: 'two words' })).not.toThrow();
    // Only where issues open stays required to be well formed: without it there is no issue flow.
    expect(() => issueClientFromEnv({ GITHUB_ISSUES_TOKEN: 't', GITHUB_ISSUES_REPO: 'not a repo' })).toThrow(/GITHUB_ISSUES_REPO must be owner\/name/);
  });

  it('assigns the owner, and opens unassigned (keeping the label) when GitHub refuses the login', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let refuse: 'assignee' | 'both' | 'none' = 'none';
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if ((refuse === 'assignee' || refuse === 'both') && body.assignees) return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
      if (refuse === 'both' && body.labels) return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
      return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/a/b/issues/7' }), { status: 201 });
    }) as unknown as typeof fetch;
    const client = new GitHubIssues('t', 'a/b', fetchImpl);
    expect(await client.open('t', 'b', ['perf-drop'], ['owner'])).toEqual({ number: 7, url: 'https://github.com/a/b/issues/7', assigned: true });
    expect(bodies.at(-1)).toMatchObject({ labels: ['perf-drop'], assignees: ['owner'] });
    // A login GitHub cannot assign: the issue opens without it, label kept, and says so.
    refuse = 'assignee';
    bodies.length = 0;
    expect(await client.open('t', 'b', ['perf-drop'], ['owner'])).toMatchObject({ number: 7, assigned: false });
    expect(bodies.map((body) => [body.labels, body.assignees])).toEqual([
      [['perf-drop'], ['owner']],
      [['perf-drop'], undefined],
    ]);
    // Refused for the label too: the assignee goes first, then the label; the drop is never lost.
    refuse = 'both';
    bodies.length = 0;
    expect(await client.open('t', 'b', ['perf-drop'], ['owner'])).toMatchObject({ number: 7, assigned: false });
    expect(bodies.map((body) => [body.labels, body.assignees])).toEqual([
      [['perf-drop'], ['owner']],
      [['perf-drop'], undefined],
      [undefined, undefined],
    ]);
  });

  it('counts a day as good only when the 10 point rule judged it (review #4)', () => {
    const on = (version: string, score: number) => ({ ...day(score), lighthouseVersion: version });
    const oldDays = [90, 91, 89].map((score) => on('13.6.0', score));
    const judged =baselineOf([on('13.7.0', 90), on('13.7.0', 91), on('13.7.0', 89)], '13.7.0')!;
    const scanDay = (drop: boolean, extra: object = {}) => ({ baseline: judged, lighthouseVersion: '13.7.0', drop, ...extra });
    expect(judgedGood(scanDay(false))).toBe(true);
    // A drop its second run did not confirm is noise: still good. A confirmed or pending one is not.
    expect(judgedGood(scanDay(true, { confirmed: false }))).toBe(true);
    expect(judgedGood(scanDay(true, { confirmed: true }))).toBe(false);
    expect(judgedGood(scanDay(true))).toBe(false);
    // Not judged by score: no baseline yet, the rule paused after an update, or a day on another version.
    expect(judgedGood({ baseline: null, lighthouseVersion: '13.7.0', drop: false })).toBe(false);
    expect(judgedGood({ baseline: baselineOf(oldDays, '13.7.0')!, lighthouseVersion: '13.7.0', drop: false })).toBe(false);
    expect(judgedGood(scanDay(false, { lighthouseVersion: '13.8.0' }))).toBe(false);
    // A baseline saved before versions were stored (no version, no scoreRule) judged as before.
    expect(judgedGood({ baseline: { lighthouseVersion: undefined, scoreRule: undefined }, drop: false })).toBe(true);
  });

  /** A fake GitHub that answers as the real one did on a test repository (see the PR for the recorded replies). */
  function realisticGitHub(behaviour: { refuseLogin?: string; refuseLabel?: string; dropAssigneesSilently?: boolean }) {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { labels?: string[]; assignees?: string[] };
      bodies.push(body);
      const errors = [
        ...(body.assignees?.includes(behaviour.refuseLogin ?? '\0')
          ? [{ message: `assignees ${behaviour.refuseLogin} cannot be assigned to this issue`, resource: 'Issue', field: 'assignees', code: 'invalid' }]
          : []),
        ...(body.labels?.includes(behaviour.refuseLabel ?? '\0') ? [{ value: behaviour.refuseLabel, resource: 'Label', field: 'name', code: 'invalid' }] : []),
      ];
      if (errors.length) return new Response(JSON.stringify({ message: 'Validation Failed', errors }), { status: 422 });
      const assignees = behaviour.dropAssigneesSilently ? [] : (body.assignees ?? []).map((login) => ({ login }));
      return new Response(JSON.stringify({ number: 7, html_url: 'https://github.com/a/b/issues/7', assignees, labels: (body.labels ?? []).map((name) => ({ name })) }), { status: 201 });
    }) as unknown as typeof fetch;
    return { client: new GitHubIssues('t', 'a/b', fetchImpl), bodies };
  }

  it('drops only what GitHub names: a refused label keeps a valid owner (self-review #3, checked against GitHub)', async () => {
    const { client, bodies } = realisticGitHub({ refuseLabel: 'perf-drop' });
    expect(await client.open('t', 'b', ['perf-drop'], ['owner'])).toEqual({ number: 7, url: 'https://github.com/a/b/issues/7', assigned: true });
    expect(bodies.map((body) => [body.labels, body.assignees])).toEqual([
      [['perf-drop'], ['owner']],
      [undefined, ['owner']],
    ]);
    // A login GitHub names: dropped, the label kept, and reported unassigned.
    const refusedLogin = realisticGitHub({ refuseLogin: 'nobody' });
    expect(await refusedLogin.client.open('t', 'b', ['perf-drop'], ['nobody'])).toMatchObject({ assigned: false });
    expect(refusedLogin.bodies.map((body) => [body.labels, body.assignees])).toEqual([
      [['perf-drop'], ['nobody']],
      [['perf-drop'], undefined],
    ]);
    // Both named at once: both dropped in one retry.
    const both = realisticGitHub({ refuseLogin: 'nobody', refuseLabel: 'perf-drop' });
    expect(await both.client.open('t', 'b', ['perf-drop'], ['nobody'])).toMatchObject({ assigned: false });
    expect(both.bodies).toHaveLength(2);
  });

  it('reports an owner GitHub dropped without an error as not assigned (self-review #2)', async () => {
    // GitHub opens the issue (201) but keeps no assignee when the token may not assign in the repository.
    const { client } = realisticGitHub({ dropAssigneesSilently: true });
    expect(await client.open('t', 'b', ['perf-drop'], ['owner'])).toMatchObject({ number: 7, assigned: false });
    // Logins compare without case, as GitHub's do.
    expect(await realisticGitHub({}).client.open('t', 'b', [], ['Owner'])).toMatchObject({ assigned: true });
  });

  it('links the website commits of the window in whole days, taking in the drop day', () => {
    // GitHub reads the dates as UTC midnight (05:30 in India): `until` is the day after the drop day.
    expect(changesLink({ repo: 'guvi-geek/qwik-guvi', branch: 'main', since: '2026-12-08', until: '2026-12-10' })).toBe(
      'https://github.com/guvi-geek/qwik-guvi/commits/main/?since=2026-12-08&until=2026-12-11',
    );
    expect(changesLink({ repo: 'a/b', branch: 'release/v 2', since: '2026-12-31', until: '2026-12-31' })).toBe(
      'https://github.com/a/b/commits/release/v%202/?since=2026-12-31&until=2027-01-01',
    );
  });

  it('puts only dates and the link in the issue: no commit titles or authors, and names the start day', () => {
    const window = { repo: 'guvi-geek/qwik-guvi', branch: 'main', since: '2026-12-08', sinceIsLastGood: true, until: '2026-12-10' };
    const section = changesSection(window);
    expect(section).toContain('website commits dated between 2026-12-08, the last good day, and 2026-12-10, the drop day');
    // By commit date, and it says what that leaves out (review #7).
    expect(section).toContain('The list goes by commit date: a commit dated earlier but merged in this window without a merge commit is not in it.');
    expect(section).toContain('https://github.com/guvi-geek/qwik-guvi/commits/main/?since=2026-12-08&until=2026-12-11');
    expect(section).toContain('(needs access to guvi-geek/qwik-guvi)');
    expect(section).toContain('A drop can also have no code cause');
    expect(changesSection({ ...window, sinceIsLastGood: false })).toContain('2026-12-08, the oldest baseline day (no earlier day in the last 30 was judged good)');
    const options = { url: 'https://www.guvi.in/', strategy: 'mobile' as const, scanId: '2026-12-10', baseline: baselineOf([day(92), day(90), day(91)])!, today: day(71, 'FAIL'), todayReportId: 't', confirmReportId: 'c', publicUrl: 'https://ui.test' };
    expect(issueBody({ ...options, changes: window })).toContain('**What changed:**');
    // Without a window (no earlier day kept), no section.
    expect(issueBody(options)).not.toContain('What changed');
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

  it('finds an open issue by its title, not a pull request or a closed one, lowest number first (PR #25 review)', async () => {
    let asked = '';
    const fetchImpl = (async (url: string) => {
      asked = url;
      return new Response(
        JSON.stringify([
          { number: 12, html_url: 'https://github.com/a/b/issues/12', title: 'Daily scan late: 2026-12-10 stuck at 1 of 2 items' },
          { number: 9, html_url: 'https://github.com/a/b/pull/9', title: 'Daily scan late: 2026-12-10 fix', pull_request: {} },
          { number: 11, html_url: 'https://github.com/a/b/issues/11', title: 'Daily scan late: 2026-12-10 did not start' },
          { number: 8, html_url: 'https://github.com/a/b/issues/8', title: 'Daily scan late: 2026-12-1 did not start' },
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const client = new GitHubIssues('t', 'a/b', fetchImpl);
    expect(await client.findOpen('Daily scan late: 2026-12-10 ', new Date('2026-12-09T18:30:00Z'))).toEqual({ number: 11, url: 'https://github.com/a/b/issues/11' });
    expect(asked).toBe('https://api.github.com/repos/a/b/issues?state=open&since=2026-12-09T18%3A30%3A00.000Z&per_page=100&page=1');
    expect(await client.findOpen('Daily scan late: 2026-12-11 ', new Date())).toBeNull();
    // With a label, only issues carrying it are listed (item 8 third review #1).
    await client.findOpen('Weekly scan digest: ', new Date('2026-12-09T18:30:00Z'), 'scan-digest');
    expect(asked).toBe('https://api.github.com/repos/a/b/issues?state=open&since=2026-12-09T18%3A30%3A00.000Z&per_page=100&labels=scan-digest&page=1');
  });

  it('reads every page, so an issue pushed off the first 100 is still found (follow-up self-review #1)', async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      // A full first page of newer pull requests and issues; the one looked for is on page 2.
      const issues =
        page === 1
          ? Array.from({ length: 100 }, (_, n) => ({ number: 500 - n, html_url: `https://github.com/a/b/issues/${500 - n}`, title: `Speed drop: /p${n} (mobile), 90 → 60` }))
          : [{ number: 12, html_url: 'https://github.com/a/b/issues/12', title: 'Daily scan late: 2026-12-10 did not start' }];
      return new Response(JSON.stringify(issues), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new GitHubIssues('t', 'a/b', fetchImpl);
    expect(await client.findOpen('Daily scan late: 2026-12-10 ', new Date('2026-12-09T18:30:00Z'))).toEqual({ number: 12, url: 'https://github.com/a/b/issues/12' });
    // Page 2 held fewer than 100: the last one read.
    expect(asked.map((url) => new URL(url).searchParams.get('page'))).toEqual(['1', '2']);
  });

  it('fails, not "none", when it stops at the page limit with nothing found (item 5 self-review #4)', async () => {
    let pages = 0;
    const fetchImpl = (async () => {
      pages += 1;
      const issues = Array.from({ length: 100 }, (_, n) => ({ number: 100_000 - pages * 100 - n, html_url: 'https://github.com/a/b/issues/1', title: `Speed drop: /p${n} (mobile), 90 → 60` }));
      return new Response(JSON.stringify(issues), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new GitHubIssues('t', 'a/b', fetchImpl);
    await expect(client.findOpen('Daily scan late: 2026-12-10 ', new Date('2026-12-09T18:30:00Z'))).rejects.toThrow('stopped looking');
    expect(pages).toBe(FIND_OPEN_MAX_PAGES);
  });

  it('gives up on a GitHub call with no answer, with an error that is not a refusal (PR #25 review)', async () => {
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const client = new GitHubIssues('t', 'a/b', fetchImpl, { timeoutMs: 50 });
    const failure = await client.open('t', 'b', []).catch((error: Error) => error);
    expect(String(failure)).toContain('GitHub POST /issues: no answer in 0.05 s');
    expect(failure).not.toBeInstanceOf(GitHubError);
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
    expect((await app.inject({ method: 'GET', url: '/scan/day/2026-12-10' })).statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    await app.close();
  });
});
