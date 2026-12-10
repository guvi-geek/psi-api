'use client';

import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { api, ApiError } from './api';
import { PAGE_SIZE, pageOf } from './requests';
import { href } from './router';
import { scoreBand } from './run';
import { pageAddress, SITE } from './scan-ui';
import { useApi } from './use-api';

/**
 * The daily scan (#20): its settings and on/off switch, the last scan, one row of
 * results per page, and the page list. The server runs the scan; this only reads
 * it and changes its settings and pages.
 */

type Strategy = 'mobile' | 'desktop';

interface Cell {
  status: 'queued' | 'running' | 'done' | 'failed' | 'skipped' | null;
  score?: number | null;
  scoreMin?: number | null;
  scoreMax?: number | null;
  lcp?: number | null;
  tbt?: number | null;
  cls?: number | null;
  verdict?: 'PASS' | 'FAIL' | null;
  baselineScore?: number | null;
  delta?: number | null;
  /** The Lighthouse version PSI measured this day on; null when not known. */
  lighthouseVersion?: string | null;
  /**
   * Why the 10 point rule did not compare this day (too few days on a new Lighthouse version, or a
   * baseline on another version), in words; null when it did. Only PASS to FAIL counted then.
   */
  pauseNote?: string | null;
  drop?: boolean;
  confirmed?: boolean | null;
  /** The state of the same-day second run that confirms a drop, when there is one. */
  confirmStatus?: 'queued' | 'running' | 'done' | 'failed' | 'skipped' | null;
  reportId?: string | null;
  error?: string | null;
  issue: { issueNumber: number; issueUrl: string } | null;
}

interface ScanState {
  today: string;
  settings: { enabled: boolean; timeIst: string; strategies: Strategy[]; runs: number; updatedAt: string | null; updatedBy: string | null };
  issues: { on: boolean; repo: string | null };
  lastRun: {
    scanId: string;
    status: 'running' | 'done' | 'stopped';
    trigger: 'schedule' | 'manual';
    startedBy: string;
    startedAt: string;
    finishedAt: string | null;
    total: number;
  } | null;
  /** Items of today's finished or stopped scan that Retry would put back. */
  retryable: number;
  results: Array<{ url: string; group: 'A' | 'B' | null; mobile: Cell | null; desktop: Cell | null }>;
}

interface Page {
  id: string;
  url: string;
  group: 'A' | 'B';
  active: boolean;
  updatedAt: string;
  updatedBy: string;
}

const REFRESH_MS = 20_000;

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
const ms = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${Math.round(value)} ms`);

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}` || '/';
  } catch {
    return url;
  }
}

export function ScanView() {
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion((value) => value + 1);
  const scan = useApi<ScanState>('/scan', version);
  const pages = useApi<{ pages: Page[]; groupBChangedAt: string | null }>('/scan/pages', version);
  const [actionError, setActionError] = useState<string | null>(null);
  // The last good answer stays on screen when one refresh fails (a dropped tunnel, say).
  const [last, setLast] = useState<ScanState | undefined>(undefined);
  useEffect(() => {
    if (scan.data) setLast(scan.data);
  }, [scan.data]);
  const data = scan.data ?? last;
  const [lastPages, setLastPages] = useState<typeof pages.data>(undefined);
  useEffect(() => {
    if (pages.data) setLastPages(pages.data);
  }, [pages.data]);
  const pageList = pages.data ?? lastPages;

  // A scan in progress fills in row by row: read it again every 20 seconds.
  const running = data?.lastRun?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setVersion((value) => value + 1), REFRESH_MS);
    return () => clearInterval(timer);
  }, [running]);

  /** True when the request succeeded. */
  async function act(request: () => Promise<unknown>): Promise<boolean> {
    setActionError(null);
    let ok = true;
    try {
      await request();
    } catch (error) {
      ok = false;
      setActionError(error instanceof ApiError ? error.message : String(error));
    }
    refresh();
    return ok;
  }

  if (scan.error && !data) {
    return (
      <section className="page">
        <h1 className="page-title">Daily scan</h1>
        <p className="alert alert-warn">{scan.error.message}</p>
      </section>
    );
  }
  return (
    <section className="page page-wide scan">
      <h1 className="page-title">Daily scan</h1>
      <p className="lede">
        Every day the key pages are measured, mobile first, 10 runs each. A drop is the verdict turning from PASS to FAIL, or the
        score 10 or more points under the median of the last 7 days. A second run the same day confirms it before an issue opens.
      </p>
      {actionError && <p className="alert alert-bad">{actionError}</p>}
      {scan.error && data && <p className="alert alert-warn">Could not refresh: {scan.error.message}. Showing the last answer.</p>}
      {pages.error && lastPages && <p className="alert alert-warn">Could not refresh the page list: {pages.error.message}. Showing the last list.</p>}
      {!data ? (
        <p className="muted">Loading</p>
      ) : (
        <>
          <div className="scan-top">
            <Settings
              data={data}
              activePages={pageList?.pages.filter((page) => page.active).length}
              onSave={(body) => act(() => api('/scan/settings', { method: 'PUT', body: JSON.stringify(body) }))}
            />
            <LastScan
              data={data}
              onRun={() => act(() => api('/scan/run', { method: 'POST', body: '{}' }))}
              onRetry={() => act(() => api('/scan/retry', { method: 'POST', body: '{}' }))}
            />
          </div>
          <Results data={data} />
        </>
      )}
      <Pages
        data={pageList}
        onAdd={async (url, group) => {
          // The add form shows its own refusal next to the fields, not in the alert at the top.
          try {
            await api('/scan/pages', { method: 'POST', body: JSON.stringify({ url, group }) });
            return null;
          } catch (error) {
            return error instanceof ApiError ? error.message : String(error);
          } finally {
            refresh();
          }
        }}
        onChange={(id, change) => act(() => api(`/scan/pages/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(change) }))}
      />
    </section>
  );
}

type SettingsDraft = { enabled: boolean; timeIst: string; strategies: Strategy[] };

const draftOf = (settings: ScanState['settings']): SettingsDraft => ({
  enabled: settings.enabled,
  timeIst: settings.timeIst,
  strategies: (['mobile', 'desktop'] as const).filter((strategy) => settings.strategies.includes(strategy)),
});

/**
 * The scan's settings, edited as a draft: every control changes at once on screen, and
 * nothing reaches the server until Save. Save sends only the fields that changed.
 */
function Settings({
  data,
  activePages,
  onSave,
}: {
  data: ScanState;
  activePages: number | undefined;
  onSave: (body: Partial<SettingsDraft>) => Promise<boolean>;
}) {
  const { settings } = data;
  const saved = draftOf(settings);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<SettingsDraft>(saved);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  // A newer saved version (this save, or someone else's) replaces the draft, unless it has unsaved edits.
  const [base, setBase] = useState(savedKey);
  if (base !== savedKey) {
    setBase(savedKey);
    if (JSON.stringify(draft) === base) setDraft(saved);
  }

  const changes: Partial<SettingsDraft> = {};
  if (draft.enabled !== saved.enabled) changes.enabled = draft.enabled;
  if (draft.timeIst !== saved.timeIst) changes.timeIst = draft.timeIst;
  if (draft.strategies.join() !== saved.strategies.join()) changes.strategies = draft.strategies;
  const dirty = Object.keys(changes).length > 0;
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.timeIst);

  const toggleStrategy = (strategy: Strategy) => {
    setJustSaved(false);
    setDraft((current) => {
      const has = current.strategies.includes(strategy);
      // At least one strategy is scanned: to stop scanning, turn the scan off.
      if (has && current.strategies.length === 1) return current;
      const next = has ? current.strategies.filter((entry) => entry !== strategy) : [...current.strategies, strategy];
      return { ...current, strategies: (['mobile', 'desktop'] as const).filter((entry) => next.includes(entry)) };
    });
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || !validTime || saving) return;
    setSaving(true);
    const ok = await onSave(changes);
    setSaving(false);
    setJustSaved(ok);
  }

  const items = activePages === undefined ? null : activePages * draft.strategies.length;

  return (
    <form className="panel scan-settings" onSubmit={(event) => void save(event)}>
      <h2 className="panel-title">Settings</h2>

      <div className="scan-setting">
        <span className="scan-setting-name" id="scan-enabled-label">
          Daily scan
        </span>
        <div className="scan-setting-controls">
          <label className="switch" title={draft.enabled ? 'Starts by itself every day at this time.' : 'Off: only Run now starts a scan.'}>
            <input
              type="checkbox"
              role="switch"
              aria-labelledby="scan-enabled-label"
              checked={draft.enabled}
              onChange={(event) => {
                setJustSaved(false);
                setDraft((current) => ({ ...current, enabled: event.target.checked }));
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            <span className="switch-label">{draft.enabled ? 'On' : 'Off'}</span>
          </label>
          <label className="scan-setting-inline" htmlFor="scan-time">
            at
          </label>
          <input
            id="scan-time"
            className="input scan-time-input"
            type="time"
            title="Start time, India time: the scan starts at the first minute after it."
            aria-label="Start time (IST)"
            value={draft.timeIst}
            aria-invalid={validTime ? undefined : true}
            onChange={(event) => {
              setJustSaved(false);
              setDraft((current) => ({ ...current, timeIst: event.target.value }));
            }}
            required
          />
          <span className="scan-setting-inline">IST</span>
        </div>
      </div>

      <div className="scan-setting">
        <span className="scan-setting-name" id="scan-strategies-label">
          Strategies
        </span>
        <div className="scan-setting-controls">
          <div className="segmented" role="group" aria-labelledby="scan-strategies-label">
            {(['mobile', 'desktop'] as const).map((strategy) => {
              const on = draft.strategies.includes(strategy);
              const last = on && draft.strategies.length === 1;
              return (
                <label key={strategy} className={`segment${on ? ' is-on' : ''}`} title={last ? 'At least one strategy is scanned. To stop scanning, turn the scan off.' : undefined}>
                  <input type="checkbox" checked={on} disabled={last} onChange={() => toggleStrategy(strategy)} />
                  {strategy === 'mobile' ? 'Mobile' : 'Desktop'}
                </label>
              );
            })}
          </div>
          {items !== null && (
            <span className="scan-setting-inline" title="Mobile items run first. Each item is 10 PSI runs.">
              {items} item{items === 1 ? '' : 's'}, {items * settings.runs} PSI calls a day
            </span>
          )}
        </div>
      </div>

      <div className="scan-settings-foot">
        <button className="button button-primary" type="submit" disabled={!dirty || !validTime || saving} aria-busy={saving}>
          {saving && <span className="spinner spinner-small" aria-hidden="true" />}
          {saving ? 'Saving' : 'Save'}
        </button>
        {dirty && !saving && (
          <button
            className="button button-quiet"
            type="button"
            onClick={() => {
              setDraft(saved);
              setJustSaved(false);
            }}
          >
            Discard
          </button>
        )}
        <span className="scan-setting-inline" role="status">
          {saving ? '' : dirty ? 'Unsaved changes' : justSaved ? 'Saved' : ''}
        </span>
      </div>
      <p className="note scan-settings-meta">
        {settings.updatedBy ? `Changed by ${settings.updatedBy}, ${when(settings.updatedAt)}.` : 'Defaults, never changed.'}{' '}
        {data.issues.on ? `Drops open issues in ${data.issues.repo}.` : 'Issue flow off (no GITHUB_ISSUES_TOKEN).'}
      </p>
    </form>
  );
}

function LastScan({ data, onRun, onRetry }: { data: ScanState; onRun: () => Promise<boolean>; onRetry: () => Promise<boolean> }) {
  const run = data.lastRun;
  const cells = data.results.flatMap((row) => [row.mobile, row.desktop]).filter((cell): cell is Cell => cell !== null && cell.status !== null);
  const count = (status: Cell['status']) => cells.filter((cell) => cell.status === status).length;
  // Second runs of a drop that failed: Retry counts them too.
  const secondRunsFailed = cells.filter((cell) => cell.confirmStatus === 'failed').length;
  // PSI picks the Lighthouse version; a scan can straddle an update, so every version seen is listed.
  const versions = [...new Set(cells.map((cell) => cell.lighthouseVersion).filter((version): version is string => Boolean(version)))].sort((a, b) =>
    // As version numbers: 13.9.0 before 13.10.0.
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const paused = cells.filter((cell) => cell.pauseNote).length;
  const ranToday = run?.scanId === data.today;
  return (
    <div className="panel">
      <h2 className="panel-title">Last scan</h2>
      {run ? (
        <dl className="facts scan-facts">
          <div>
            <dt>Day</dt>
            <dd>
              {run.scanId} ({run.trigger === 'manual' ? `Run now by ${run.startedBy}` : 'scheduled'})
            </dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{when(run.startedAt)}</dd>
          </div>
          <div>
            <dt>Finished</dt>
            <dd>
              {run.status === 'running' ? (
                <>
                  <span className="spinner spinner-small" aria-hidden="true" />
                  Running
                </>
              ) : run.status === 'stopped' ? (
                'Stopped (a newer scan started)'
              ) : (
                when(run.finishedAt)
              )}
            </dd>
          </div>
          <div>
            <dt>Items</dt>
            <dd>
              {count('done')} done, {count('failed')} failed{run.status === 'running' ? `, ${count('queued') + count('running')} to go` : ''}
              {secondRunsFailed > 0 ? `, ${secondRunsFailed} second run${secondRunsFailed === 1 ? '' : 's'} failed` : ''}
            </dd>
          </div>
          {versions.length > 0 && (
            <div>
              <dt>Lighthouse</dt>
              <dd>
                {versions.join(', ')}
                {paused > 0 && (
                  <span className="muted" title="Scores are not compared across Lighthouse versions. PASS to FAIL still counts as a drop. Each item's score says why.">
                    {' '}
                    (10 point rule paused on {paused} item{paused === 1 ? '' : 's'})
                  </span>
                )}
              </dd>
            </div>
          )}
        </dl>
      ) : (
        <p className="muted">No scan yet.</p>
      )}
      <ScanAction run={run} ranToday={ranToday} retryable={data.retryable} done={count('done')} onRun={onRun} onRetry={onRetry} />
    </div>
  );
}

/**
 * The one action that fits today's scan: Run now before it starts; nothing while it runs or
 * once every item has its result; Retry for the items a finished or stopped scan left without one.
 */
function ScanAction({
  run,
  ranToday,
  retryable,
  done,
  onRun,
  onRetry,
}: {
  run: ScanState['lastRun'];
  ranToday: boolean;
  retryable: number;
  done: number;
  onRun: () => Promise<boolean>;
  onRetry: () => Promise<boolean>;
}) {
  const [busy, setBusy] = useState(false);
  const press = (action: () => Promise<boolean>) => {
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  // Today's scan running: nothing to start.
  if (run?.status === 'running' && ranToday) return <p className="note">Today's scan is running. Results fill in as each page finishes.</p>;
  // An earlier day's scan still running (past midnight, or stuck): Run now starts today's and stops it.
  if (run?.status === 'running') {
    return (
      <div className="scan-action">
        <button className="button button-primary" type="button" disabled={busy} aria-busy={busy} onClick={() => press(onRun)}>
          {busy ? 'Starting' : 'Run now'}
        </button>
        <p className="note">The scan of {run.scanId} is still running. Run now starts today's scan and stops it; its unmeasured pages are skipped.</p>
      </div>
    );
  }
  // A day whose scan had no items (no page was on) is not scanned yet: it can start again.
  if (!ranToday || run?.total === 0) {
    return (
      <button className="button button-primary" type="button" disabled={busy} aria-busy={busy} onClick={() => press(onRun)}>
        {busy ? 'Starting' : 'Run now'}
      </button>
    );
  }
  if (retryable > 0) {
    const label = run?.status === 'stopped' ? 'Retry unfinished' : 'Retry failed';
    return (
      <div className="scan-action">
        <button className="button button-primary" type="button" disabled={busy} aria-busy={busy} onClick={() => press(onRetry)}>
          {busy ? 'Queuing' : `${label} (${retryable})`}
        </button>
        <p className="note">
          Measures only the {retryable} item{retryable === 1 ? '' : 's'} without a result today, second runs of a drop included. Pages already
          measured today are not run again.
        </p>
      </div>
    );
  }
  return <p className="note text-good">Today's scan finished: {done} done. The next scan runs tomorrow.</p>;
}

/**
 * One page of rows, 20 at a time as in the Requests tab. A page number left over
 * from a longer list lands on the last real page. After Previous or Next, the page
 * scrolls by however much the pager moved, so the buttons stay under the pointer.
 */
function usePaged<T>(rows: T[]) {
  const [page, setPage] = useState(1);
  const pagerRef = useRef<HTMLElement>(null);
  const pagerTop = useRef<number | null>(null);
  useEffect(() => {
    const before = pagerTop.current;
    pagerTop.current = null;
    if (before === null || !pagerRef.current) return;
    const moved = pagerRef.current.getBoundingClientRect().top - before;
    if (moved !== 0) window.scrollBy(0, moved);
  }, [page]);
  const shown = pageOf(rows.length, page, PAGE_SIZE);
  const goTo = (next: number) => {
    pagerTop.current = pagerRef.current?.getBoundingClientRect().top ?? null;
    setPage(next);
  };
  return { rows: rows.slice(shown.start, shown.end), shown, goTo, pagerRef, total: rows.length };
}

function Pager({ label, noun, paged }: { label: string; noun: [string, string]; paged: ReturnType<typeof usePaged<unknown>> }) {
  const { shown, goTo, pagerRef, total } = paged;
  if (total === 0) return null;
  return (
    <nav className="pager" aria-label={label} ref={pagerRef as RefObject<HTMLElement>}>
      <span className="pager-status" aria-live="polite">
        Showing {shown.start + 1}–{shown.end} of {total} {total === 1 ? noun[0] : noun[1]}
      </span>
      {shown.pages > 1 && (
        <span className="pager-controls">
          <button type="button" className="button button-quiet" onClick={() => goTo(shown.page - 1)} disabled={shown.page === 1}>
            Previous
          </button>
          <span className="pager-page">
            Page {shown.page} of {shown.pages}
          </span>
          <button type="button" className="button button-quiet" onClick={() => goTo(shown.page + 1)} disabled={shown.page === shown.pages}>
            Next
          </button>
        </span>
      )}
    </nav>
  );
}

type ResultRow = ScanState['results'][number];

/** A row's drops: a cell under its baseline today, or with an issue still open. */
const dropsIn = (rows: ResultRow[]) => rows.filter((row) => [row.mobile, row.desktop].some((cell) => cell?.drop || cell?.issue)).length;

/** The last scan, one tab per group as in Pages. A tab names how many of its pages show a drop. */
function Results({ data }: { data: ScanState }) {
  const [tab, setTab] = useState<Group>('A');
  if (data.results.length === 0) return <p className="empty">No pages in the scan. Add them below.</p>;
  const rowsOf = (group: Group) => data.results.filter((row) => (row.group ?? 'A') === group);
  return (
    <div className="panel table-panel">
      <h2 className="panel-title">Results{data.lastRun ? `, ${data.lastRun.scanId}` : ''}</h2>
      <div className="tabs scan-group-tabs" role="tablist" aria-label="Result groups">
        {(['A', 'B'] as const).map((group) => {
          const rows = rowsOf(group);
          const drops = dropsIn(rows);
          return (
            <button
              key={group}
              type="button"
              role="tab"
              id={`scan-results-tab-${group}`}
              aria-selected={tab === group}
              aria-controls="scan-results-panel"
              className={`tab${tab === group ? ' is-on' : ''}`}
              onClick={() => setTab(group)}
            >
              Group {group} · {GROUP_INFO[group].name}
              <span className="scan-tab-count" title={`${rows.length} page${rows.length === 1 ? '' : 's'}`}>
                {rows.length}
              </span>
              {drops > 0 && (
                <span className="scan-tab-count scan-tab-alert" title={`${drops} page${drops === 1 ? '' : 's'} with a drop or an open issue`}>
                  {drops} drop{drops === 1 ? '' : 's'}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div id="scan-results-panel" role="tabpanel" aria-labelledby={`scan-results-tab-${tab}`}>
        {/* A key per group: each tab keeps its own page number. */}
        <ResultsTable key={tab} group={tab} rows={rowsOf(tab)} />
      </div>
    </div>
  );
}

function ResultsTable({ group, rows }: { group: Group; rows: ResultRow[] }) {
  const paged = usePaged(rows);
  if (rows.length === 0) return <p className="empty">No Group {group} pages in this scan.</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="table scan-table">
          {/* Fixed widths: an empty Desktop column keeps its share instead of Mobile taking it. */}
          <colgroup>
            <col className="scan-col-page" />
            <col className="scan-col-strategy" />
            <col className="scan-col-strategy" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Mobile</th>
              <th scope="col">Desktop</th>
            </tr>
          </thead>
          <tbody>
            {paged.rows.map((row) => (
              <tr key={row.url}>
                <td>
                  <a href={row.url} target="_blank" rel="noreferrer" className="mono scan-path" title={row.url}>
                    {pathOf(row.url)}
                  </a>
                </td>
                <td>
                  <ResultCell cell={row.mobile} />
                </td>
                <td>
                  <ResultCell cell={row.desktop} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager label={`Group ${group} result pages`} noun={['page', 'pages']} paged={paged} />
    </>
  );
}

/** How a cell names an item that has no result yet. */
const CELL_STATUS: Record<string, string> = { queued: 'Queued', running: 'Running', skipped: 'Skipped' };

function ResultCell({ cell }: { cell: Cell | null }) {
  if (!cell) return <span className="muted">—</span>;
  const issue = cell.issue && (
    <a href={cell.issue.issueUrl} target="_blank" rel="noreferrer" className="badge badge-bad">
      Issue #{cell.issue.issueNumber}
    </a>
  );
  if (cell.status !== 'done') {
    return (
      <div className="scan-cell">
        <span className="muted" title={cell.error ?? undefined}>
          {/* Being measured now: 10 PSI runs, 1 to 3 minutes. */}
          {cell.status === 'running' && <span className="spinner spinner-small" aria-hidden="true" />}
          {cell.status === 'failed' ? `Failed${cell.error ? `: ${cell.error}` : ''}` : (CELL_STATUS[cell.status ?? ''] ?? 'Not scanned')}
        </span>
        {issue}
      </div>
    );
  }
  const score = Math.round(cell.score ?? 0);
  const delta = cell.delta === null || cell.delta === undefined ? null : Math.round(cell.delta);
  return (
    <div className="scan-cell">
      <div className="scan-score">
        <span className={`strong text-${scoreBand(score)}`}>{score}</span>
        <span className="muted">
          ({Math.round(cell.scoreMin ?? score)}–{Math.round(cell.scoreMax ?? score)})
        </span>
        {delta !== null && (
          <span
            className={cell.drop ? 'text-bad' : 'muted'}
            title={`Baseline ${Math.round(cell.baselineScore ?? 0)}${cell.pauseNote ? `. ${cell.pauseNote}` : ''}`}
          >
            {delta > 0 ? '+' : ''}
            {delta} vs baseline{cell.pauseNote ? ' (paused)' : ''}
          </span>
        )}
        <span className={cell.verdict === 'FAIL' ? 'text-bad' : 'text-good'}>{cell.verdict}</span>
        {/* A link styled as a button: it opens the report page, so open-in-new-tab still works. */}
        {cell.reportId && (
          <a className="button button-quiet scan-report-button" href={href.report(cell.reportId)} title="Open this page's report">
            Report
          </a>
        )}
      </div>
      <div className="muted">
        LCP {ms(cell.lcp)} · TBT {ms(cell.tbt)} · CLS {cell.cls === null || cell.cls === undefined ? '—' : cell.cls.toFixed(3)}
      </div>
      {(cell.drop || issue) && (
        <div className="scan-links">
          {cell.drop && <span className="text-bad">{dropLabel(cell)}</span>}
          {issue}
        </div>
      )}
    </div>
  );
}

/** What a drop means for this cell: with an issue open, each failing day is compared with the issue's baseline. */
function dropLabel(cell: Cell): string {
  if (cell.issue) return 'Still under the issue baseline';
  if (cell.confirmed === true) return 'Drop confirmed';
  if (cell.confirmed === false) return 'Drop not confirmed';
  // The second run never got a result: no issue opens. Retry can run it again once the scan is over.
  if (cell.confirmStatus === 'failed') return 'Drop, second run failed';
  if (cell.confirmStatus === 'skipped') return 'Drop, second run did not run';
  return 'Drop, second run pending';
}

type Group = 'A' | 'B';

const GROUP_INFO: Record<Group, { name: string; about: string }> = {
  A: { name: 'Stable', about: 'Course and landing pages that stay for months.' },
  B: { name: 'Campaign', about: 'Campaign pages (/mlp/, /webinar/). SEO swaps them each month for the top 6 by GA4 key events.' },
};

type PageChange = { group?: Group; active?: boolean };

/**
 * The scan's pages, one tab per group. Each tab says what its group is for, adds pages to that
 * group, and lists them. Turning a page on or off, or moving it to the other group, shows at once
 * and saves in the background; a refused change goes back.
 */
function Pages({
  data,
  onAdd,
  onChange,
}: {
  data: { pages: Page[]; groupBChangedAt: string | null } | undefined;
  /** Resolves to the server's refusal, or null when the page was added. */
  onAdd: (url: string, group: Group) => Promise<string | null>;
  onChange: (id: string, change: PageChange) => Promise<boolean>;
}) {
  const [tab, setTab] = useState<Group>('A');
  // Changes shown before the server confirms them, by page id.
  const [pending, setPending] = useState<Record<string, PageChange>>({});

  const pages = (data?.pages ?? []).map((page) => ({ ...page, ...pending[page.id] }));
  // Once the list from the server shows a change, it no longer needs to be overlaid.
  useEffect(() => {
    if (!data) return;
    setPending((current) => {
      const left = Object.entries(current).filter(([id, change]) => {
        const page = data.pages.find((entry) => entry.id === id);
        return page && Object.entries(change).some(([key, value]) => page[key as keyof Page] !== value);
      });
      return left.length === Object.keys(current).length ? current : Object.fromEntries(left);
    });
  }, [data]);

  const change = (id: string, next: PageChange) => {
    setPending((current) => ({ ...current, [id]: { ...current[id], ...next } }));
    void onChange(id, next).then((ok) => {
      if (ok) return;
      setPending((current) => {
        const { [id]: _refused, ...rest } = current;
        return rest;
      });
    });
  };

  const counts = (group: Group) => {
    const inGroup = pages.filter((page) => page.group === group);
    return { total: inGroup.length, on: inGroup.filter((page) => page.active).length };
  };

  return (
    <div className="panel table-panel">
      <div className="scan-panel-head">
        <h2 className="panel-title">Pages</h2>
        {data && <span className="muted scan-panel-count">{pages.filter((page) => page.active).length} scanned</span>}
      </div>

      <div className="tabs scan-group-tabs" role="tablist" aria-label="Page groups">
        {(['A', 'B'] as const).map((group) => {
          const { total, on } = counts(group);
          return (
            <button
              key={group}
              type="button"
              role="tab"
              id={`scan-tab-${group}`}
              aria-selected={tab === group}
              aria-controls="scan-group-panel"
              className={`tab${tab === group ? ' is-on' : ''}`}
              onClick={() => setTab(group)}
            >
              Group {group} · {GROUP_INFO[group].name}
              {data && (
                <span className="scan-tab-count" title={`${on} of ${total} scanned`}>
                  {on}/{total}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div id="scan-group-panel" role="tabpanel" aria-labelledby={`scan-tab-${tab}`}>
        <p className="note scan-group-about">
          {GROUP_INFO[tab].about}
          {tab === 'B' && ` Last change: ${data?.groupBChangedAt ? when(data.groupBChangedAt) : '—'}.`}
        </p>
        {/* A key per group: each tab keeps its own add field and its own page number. */}
        <AddPage key={`add-${tab}`} group={tab} onAdd={onAdd} />
        {data && <GroupList key={`list-${tab}`} group={tab} pages={pages.filter((page) => page.group === tab)} onChange={change} />}
      </div>
    </div>
  );
}

function AddPage({ group, onAdd }: { group: Group; onAdd: (url: string, group: Group) => Promise<string | null> }) {
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'done'; text: string } | null>(null);
  const address = pageAddress(url);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!address) {
      setMessage({ kind: 'error', text: 'Enter a page address, like /mlp/new-campaign or https://www.guvi.in/mlp/new-campaign.' });
      return;
    }
    setAdding(true);
    const refused = await onAdd(address, group);
    setAdding(false);
    // A refusal (already listed, not measurable) keeps the address, so it can be fixed.
    if (refused) {
      setMessage({ kind: 'error', text: refused });
      return;
    }
    setMessage({ kind: 'done', text: `Added ${pathOf(address)}. The next scan measures it.` });
    setUrl('');
  }

  return (
    <form className="scan-add" onSubmit={(event) => void submit(event)} noValidate>
      <div className="scan-add-row">
        <input
          className="input scan-add-address"
          type="text"
          inputMode="url"
          spellCheck={false}
          placeholder={group === 'B' ? '/mlp/new-campaign' : '/zen-class/new-course'}
          aria-label={`Page to add to Group ${group}`}
          aria-describedby={`scan-add-help-${group}`}
          aria-invalid={message?.kind === 'error' ? true : undefined}
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setMessage(null);
          }}
        />
        <button className="button button-primary" type="submit" disabled={adding} aria-busy={adding}>
          {adding && <span className="spinner spinner-small" aria-hidden="true" />}
          {adding ? 'Adding' : `Add to Group ${group}`}
        </button>
      </div>
      {message ? (
        <p className={message.kind === 'error' ? 'form-error' : 'note text-good'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      ) : (
        <p className="note" id={`scan-add-help-${group}`}>
          {address && url.trim() !== address ? (
            <>
              Adds <span className="mono">{address}</span>
            </>
          ) : (
            <>A path is enough: pages are on {SITE}.</>
          )}
        </p>
      )}
    </form>
  );
}

function GroupList({ group, pages, onChange }: { group: Group; pages: Page[]; onChange: (id: string, change: PageChange) => void }) {
  const paged = usePaged(pages);
  const other: Group = group === 'A' ? 'B' : 'A';
  if (pages.length === 0) return <p className="empty">No pages in Group {group} yet. Add one above.</p>;
  return (
    <>
      <div className="table-scroll">
        <table className="table scan-pages-table">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Scanned</th>
              <th scope="col">Changed</th>
              <th scope="col">
                <span className="visually-hidden">Move</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {paged.rows.map((page) => (
              <tr key={page.id} className={page.active ? undefined : 'scan-page-off'}>
                <td className="mono" title={page.url}>
                  <span className="scan-path">{pathOf(page.url)}</span>
                </td>
                <td>
                  <button
                    type="button"
                    className={`scan-toggle ${page.active ? 'is-on' : 'is-off'}`}
                    aria-pressed={page.active}
                    aria-label={`${pathOf(page.url)}: ${page.active ? 'scanned. Turn off' : 'not scanned. Turn on'}`}
                    title={page.active ? 'Scanned. Click to turn off.' : 'Not scanned. Click to turn on.'}
                    onClick={() => onChange(page.id, { active: !page.active })}
                  >
                    {page.active ? 'On' : 'Off'}
                  </button>
                </td>
                <td className="muted">
                  {page.updatedBy}, {when(page.updatedAt)}
                </td>
                <td className="num">
                  <button type="button" className="button button-quiet scan-move" onClick={() => onChange(page.id, { group: other })}>
                    Move to {other}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager label={`Group ${group} pages`} noun={['page', 'pages']} paged={paged} />
    </>
  );
}
