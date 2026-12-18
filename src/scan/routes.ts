/**
 * The daily scan's HTTP routes (#20). Every body is checked with zod. Writes take
 * only JSON bodies, like /reanalyze: a JSON request needs a CORS preflight, which
 * this server never grants, so another site open in the browser cannot send one.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { validateTargetUrl } from '../psiClient.js';
import type { DailyScan } from './daily-scan.js';
import { istDate, pauseNote } from './rules.js';
import type { PerfIssue, ScanItem, ScanPage } from './scan-store.js';

const settingsBody = z
  .object({
    enabled: z.boolean().optional(),
    timeIst: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'timeIst must be HH:MM, 24-hour, India time')
      .optional(),
    strategies: z
      .array(z.enum(['mobile', 'desktop']))
      .min(1)
      .max(2)
      .refine((list) => new Set(list).size === list.length, 'each strategy once')
      .optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'send enabled, timeIst or strategies');

const pageBody = z.object({ url: z.string().min(1).max(2000), group: z.enum(['A', 'B']) }).strict();
const pagePatch = z
  .object({ group: z.enum(['A', 'B']).optional(), active: z.boolean().optional() })
  .strict()
  .refine((body) => body.group !== undefined || body.active !== undefined, 'send group or active');

/** A real calendar day as `YYYY-MM-DD`: 2026-02-30 is refused, not read as 2 March. */
export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * The results table of one scan day: a row per page in its items or in `extraUrls`, a cell per
 * strategy, with the day's second run and the issue open for it. Group A first, then by address.
 */
function buildResults(
  allItems: ScanItem[],
  issues: Array<Pick<PerfIssue, 'url' | 'strategy' | 'issueNumber' | 'issueUrl'> & { closedAt?: Date | null }>,
  extraUrls: string[],
  pages: ScanPage[],
) {
  const items = allItems.filter((item) => item.kind === 'scan');
  const key = (url: string, strategy: string) => `${url} ${strategy}`;
  const confirmOf = new Map(allItems.filter((item) => item.kind === 'confirm').map((item) => [key(item.url, item.strategy), item]));
  // An issue a past day's own scan closed is shown as closed, not as open (code review 8, #3). The live
  // view reads open issues only, so it never sets `closed`.
  const issueOf = new Map(
    issues.map((issue) => [key(issue.url, issue.strategy), { issueNumber: issue.issueNumber, issueUrl: issue.issueUrl, ...(issue.closedAt ? { closed: true } : {}) }]),
  );
  const itemOf = new Map(items.map((item) => [key(item.url, item.strategy), item]));
  const groupOf = new Map(pages.map((page) => [page.url, page.group]));
  const urls = new Set([...items.map((item) => item.url), ...extraUrls]);
  const results = [...urls].map((url) => ({
    url,
    group: groupOf.get(url) ?? itemOf.get(key(url, 'mobile'))?.group ?? itemOf.get(key(url, 'desktop'))?.group ?? null,
    mobile: itemView(itemOf.get(key(url, 'mobile')), issueOf.get(key(url, 'mobile')), confirmOf.get(key(url, 'mobile'))),
    desktop: itemView(itemOf.get(key(url, 'desktop')), issueOf.get(key(url, 'desktop')), confirmOf.get(key(url, 'desktop'))),
  }));
  results.sort((a, b) => String(a.group).localeCompare(String(b.group)) || a.url.localeCompare(b.url));
  return results;
}

/** Who made a change: Cloudflare Access's signed-in user on the live host, else "local". */
export function changedBy(req: FastifyRequest): string {
  const header = req.headers['cf-access-authenticated-user-email'];
  const email = (Array.isArray(header) ? header[0] : header)?.trim();
  return email && email.length <= 320 ? email : 'local';
}

function jsonOnly(req: FastifyRequest, reply: FastifyReply): boolean {
  if (String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return true;
  void reply.status(415).send({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'send a JSON body' } });
  return false;
}

/**
 * One page and strategy of a scan, as the results table shows it. `confirmStatus` is the state of
 * the same-day second run of a drop, so a second run that failed does not read as still pending.
 */
function itemView(item: ScanItem | undefined, issue: { issueNumber: number; issueUrl: string } | undefined, confirm?: ScanItem) {
  if (!item) return issue ? { status: null, issue } : null;
  return {
    status: item.status,
    score: item.score ?? null,
    scoreMin: item.scoreMin ?? null,
    scoreMax: item.scoreMax ?? null,
    lcp: item.lcp ?? null,
    tbt: item.tbt ?? null,
    cls: item.cls ?? null,
    verdict: item.verdict ?? null,
    baselineScore: item.baseline?.score ?? null,
    delta: item.delta,
    lighthouseVersion: item.lighthouseVersion ?? null,
    // Why the 10 point rule did not compare this day (too few days on a new Lighthouse version, or a
    // baseline on another version), in words for the view; null when it did.
    pauseNote: item.baseline ? pauseNote(item.baseline, item) : null,
    drop: item.drop,
    confirmed: item.confirmed ?? null,
    confirmStatus: confirm?.status ?? null,
    reportId: item.reportId,
    error: item.status === 'failed' ? item.error : null,
    issue: issue ?? null,
  };
}

function pageView(page: ScanPage) {
  return { id: String(page._id), url: page.url, group: page.group, active: page.active, addedAt: page.addedAt, updatedAt: page.updatedAt, updatedBy: page.updatedBy };
}

/**
 * The scan routes. With `scan` null (the scan indexes are missing), each answers 503
 * with `offReason`, and the rest of the server works as before.
 */
export function registerScanRoutes(app: FastifyInstance, scan: DailyScan | null, offReason: string): void {
  const now = () => scan?.time() ?? new Date();
  const off = (reply: FastifyReply) => reply.status(503).send({ error: { code: 'SCAN_OFF', message: offReason } });

  app.get('/scan', async (_req, reply) => {
    if (!scan) return off(reply);
    const { store } = scan;
    const today = istDate(now());
    const [settings, lastRun, pages, openIssues, openAlerts] = await Promise.all([
      store.settings(),
      store.latestRun(today),
      store.pages(),
      store.openIssues(),
      store.openAlerts(),
    ]);
    const [allItems, days] = await Promise.all([
      lastRun ? store.items(lastRun.scanId) : Promise.resolve([]),
      // Around the day the table shows, which the day picker names: the last scan's, yesterday's until
      // today's starts (code review #2).
      store.neighbourDays(lastRun?.scanId ?? today, today),
    ]);
    // What Retry would put back: only for today's scan, and only once it is not running.
    const retryable = lastRun && lastRun.scanId === today && lastRun.status !== 'running' ? await store.retryable(lastRun.scanId, now()) : 0;
    // Every active page and any page with an open issue too: a page turned off while its issue is
    // open stays in view, so the issue is not forgotten.
    const results = buildResults(allItems, openIssues, [...pages.filter((page) => page.active).map((page) => page.url), ...openIssues.map((issue) => issue.url)], pages);
    return {
      today,
      // The scan day before the one shown, and the first of all, so the view can step back through past scans.
      days: { previous: days.previous, first: days.first },
      settings: { enabled: settings.enabled, timeIst: settings.timeIst, strategies: settings.strategies, runs: settings.runs, updatedAt: settings.updatedAt, updatedBy: settings.updatedBy },
      issues: { on: scan.issuesOn, repo: scan.issuesRepo, offReason: scan.issuesOffReason },
      // Late-scan alerts still open: a day whose scan did not start, or stalled, past its deadline.
      lateScans: openAlerts.map((alert) => ({ scanId: alert.scanId, issueNumber: alert.issueNumber, issueUrl: alert.issueUrl })),
      lastRun,
      retryable,
      results,
    };
  });

  // One past (or today's) scan day, read only: its run and its results, as that day measured them.
  // A day with no scan answers 200 with `run: null`, so the view can still step to the days around it.
  app.get<{ Params: { date: string } }>('/scan/day/:date', async (req, reply) => {
    if (!scan) return off(reply);
    const date = req.params.date;
    if (!isDay(date)) return reply.status(400).send({ error: { code: 'BAD_DATE', message: 'date must be a real day, YYYY-MM-DD' } });
    const { store } = scan;
    const today = istDate(now());
    const [run, stored, dayIssues, days] = await Promise.all([store.run(date), store.items(date), store.issuesOnDay(date), store.neighbourDays(date, today)]);
    // The issues open when the day's own scan ran: one closed before it started, even after midnight by
    // the day before's scan running late, is not this day's (code review 6, #2). A day's scan never starts
    // before its IST midnight, so this only narrows what issuesOnDay found.
    const startedAt = run ? new Date(run.startedAt).getTime() : null;
    // Closed on this day only when closed by the end of its scan (or at all, while it still runs); one
    // closed later was open when this day's results were final, and keeps no closedAt here (code review 8, #3).
    const endedAt = run?.finishedAt ? new Date(run.finishedAt).getTime() : Number.POSITIVE_INFINITY;
    const issues = (startedAt === null ? dayIssues : dayIssues.filter((issue) => !issue.closedAt || new Date(issue.closedAt).getTime() >= startedAt)).map(
      (issue) => (issue.closedAt && new Date(issue.closedAt).getTime() > endedAt ? { ...issue, closedAt: null } : issue),
    );
    // A run that is no longer running measures nothing more: an item it left mid-measurement (a crash,
    // then the next day's scan stopped the day) shows as skipped, not running for good (code review 5, #3).
    // A stopped run's queued items too: a Retry racing the next day's start leaves them queued under it,
    // and no worker serves a stopped run (code review 6, #5). Not a done run's: a second run can be queued
    // for a moment before it reopens. For the view only; the stored items are not changed.
    const ended = (status: ScanItem['status']) => status === 'running' || (run?.status === 'stopped' && status === 'queued');
    const items = run && run.status !== 'running' ? stored.map((item) => (ended(item.status) ? { ...item, status: 'skipped' as const } : item)) : stored;
    // Only the pages that day measured, in the groups that day recorded on its items: today's page list
    // says nothing about a past day, and a page may have moved group since (code review 5, #2).
    const results = run ? buildResults(items, issues, [], []) : [];
    // Counted from the items: the run's own done and failed are written only when it finishes, so a
    // day stopped by the next day's scan, or still running, would read 0 (code review 2, #1).
    const daily = items.filter((item) => item.kind === 'scan');
    const counted = run && { ...run, done: daily.filter((item) => item.status === 'done').length, failed: daily.filter((item) => item.status === 'failed').length };
    return reply.send({ date, today, run: counted, results, days });
  });

  app.put('/scan/settings', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const body = settingsBody.parse(req.body ?? {});
    const settings = await scan.store.saveSettings(body, changedBy(req), now());
    // Turning it on past today's time starts today's scan at the next tick, not a minute later.
    if (body.enabled) void scan.tick().catch(() => undefined);
    return settings;
  });

  app.post('/scan/run', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const result = await scan.runNow(changedBy(req));
    if (result.reason === 'NO_PAGES') {
      return reply.status(409).send({ error: { code: 'NO_ACTIVE_PAGES', message: 'No page is on, so there is nothing to scan. Turn a page on in Pages, then Run now.' } });
    }
    if (!result.started) {
      return reply.status(409).send({ error: { code: 'SCAN_EXISTS', message: `Today's scan (${result.scanId}) already ran. Run now starts a scan only once a day.` } });
    }
    return reply.status(202).send(result);
  });

  // Retry: today's failed or unfinished items, back in today's scan. Pages already measured today are not run again.
  app.post('/scan/retry', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const result = await scan.retryToday(changedBy(req));
    const messages = {
      NO_SCAN_TODAY: `Today (${result.scanId}) has no scan yet. Use Run now.`,
      SCAN_RUNNING: `Today's scan (${result.scanId}) is still running. Retry once it has finished.`,
      NOTHING_TO_RETRY: `Every item of today's scan (${result.scanId}) has its result. Nothing to retry.`,
    } as const;
    if (result.refused) return reply.status(409).send({ error: { code: result.refused, message: messages[result.refused] } });
    return reply.status(202).send({ scanId: result.scanId, items: result.items });
  });

  // Item 5: tags the scan reports saved before tagging at save existed. Update only, safe to run again.
  app.post('/scan/tag-reports', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const result = await scan.tagOldScanReports(changedBy(req));
    if (!result) {
      return reply.status(501).send({ error: { code: 'NOT_SUPPORTED', message: 'This report store cannot tag reports.' } });
    }
    return reply.send(result);
  });

  app.get('/scan/pages', async (_req, reply) => {
    if (!scan) return off(reply);
    const pages = await scan.store.pages();
    // The last change to Group B: SEO swaps the campaign pages each month.
    const groupB = pages.filter((page) => page.group === 'B').map((page) => new Date(page.updatedAt).getTime());
    return { pages: pages.map(pageView), groupBChangedAt: groupB.length ? new Date(Math.max(...groupB)) : null };
  });

  app.post('/scan/pages', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const body = pageBody.parse(req.body ?? {});
    // The same check as a measurement: a public http(s) page. UrlValidationError answers 400.
    const { url } = validateTargetUrl(body.url);
    if (!(await scan.store.addPage(url, body.group, changedBy(req), now()))) {
      return reply.status(409).send({ error: { code: 'PAGE_EXISTS', message: `${url} is already in the scan list. Turn it on there.` } });
    }
    const page = (await scan.store.pages()).find((entry) => entry.url === url)!;
    return reply.status(201).send(pageView(page));
  });

  app.patch<{ Params: { id: string } }>('/scan/pages/:id', async (req, reply) => {
    if (!scan) return off(reply);
    if (!jsonOnly(req, reply)) return reply;
    const body = pagePatch.parse(req.body ?? {});
    const page = await scan.store.updatePage(req.params.id, body, changedBy(req), now());
    if (!page) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: `no scan page "${req.params.id}"` } });
    return pageView(page);
  });
}
