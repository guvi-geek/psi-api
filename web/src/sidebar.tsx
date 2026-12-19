'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { href } from './router';
import { formatWhen, groupReports, measuredAt, pathOf, reportsPath, scoreBand, type ReportRow } from './run';

type Page = { reports: ReportRow[]; next: string | null };

/** Where the "Show scan reports" choice is remembered in this browser. */
const SHOW_SCANS_KEY = 'psi.showScanReports';

/**
 * The CLI's --list: stored reports by host, newest first, a page at a time.
 * The filter asks the server, so it finds reports that are not loaded yet.
 * Reading them costs no quota.
 */
export function Sidebar({ activeId, version, scanActive = false }: { activeId?: string; version: number; scanActive?: boolean }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  // The daily scan's reports (about 50 a day) stay out of the list unless shown. Remembered per
  // browser; storage can be blocked, which only means the toggle starts off.
  const [showScans, setShowScans] = useState(false);
  // The list waits for the stored choice, so a browser with scan reports shown loads the list once, not
  // first without them (item 5 code review #5). Read after the first render: the page is built ahead.
  const [choiceRead, setChoiceRead] = useState(false);
  useEffect(() => {
    try {
      setShowScans(localStorage.getItem(SHOW_SCANS_KEY) === '1');
    } catch {
      /* no storage: off */
    }
    setChoiceRead(true);
  }, []);
  function toggleScans(on: boolean) {
    setShowScans(on);
    try {
      localStorage.setItem(SHOW_SCANS_KEY, on ? '1' : '0');
    } catch {
      /* no storage: this visit only */
    }
  }
  // `generation` is the first-page load this list came from; its `next` cursor belongs to that load.
  const [list, setList] = useState<{ reports: ReportRow[]; next: string | null; generation: number } | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Counts first-page loads. A list from an older load is being replaced (a new search, or the
  // list reloaded after a run): Load more on it does nothing, and its late answers are dropped (#12).
  const generation = useRef(0);

  // Wait for a pause in typing before asking the server.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  // The first page: again after each finished run (version) and for each search.
  useEffect(() => {
    if (!choiceRead) return;
    let live = true;
    generation.current += 1;
    const loading = generation.current;
    // A newer search cancels this request in the browser, so its late answer is ignored.
    // The query itself still runs on the server, stopped after 2 seconds at most.
    const request = new AbortController();
    api<Page>(reportsPath({ q: search, scans: showScans }), { signal: request.signal })
      .then((page) => {
        if (!live) return;
        setList({ reports: page.reports, next: page.next, generation: loading });
        setError(null);
        setLoadingMore(false);
      })
      .catch((caught: ApiError) => {
        if (!live) return;
        // The rows on screen answer an older search, so the error replaces them.
        setList(null);
        setError(caught);
        setLoadingMore(false);
      });
    return () => {
      live = false;
      request.abort();
    };
  }, [search, version, showScans, choiceRead]);

  async function loadMore() {
    // A list waiting for a newer first page: its cursor would skip or repeat reports.
    if (!list?.next || list.generation !== generation.current) return;
    const asked = list.generation;
    setLoadingMore(true);
    try {
      const page = await api<Page>(reportsPath({ q: search, before: list.next, scans: showScans }));
      if (generation.current !== asked) return;
      setList((current) => ({ reports: [...(current?.reports ?? []), ...page.reports], next: page.next, generation: asked }));
    } catch (caught) {
      if (generation.current !== asked) return;
      setError(caught instanceof ApiError ? caught : new ApiError(0, 'ERROR', String(caught)));
    } finally {
      if (generation.current === asked) setLoadingMore(false);
    }
  }

  const reports = list?.reports ?? [];
  const groups = groupReports(reports);
  // Shown once there is something to narrow, and kept while a search is typed.
  const showFilter = reports.length > 5 || Boolean(list?.next) || query !== '';

  return (
    <aside className="sidebar" aria-label="Saved reports">
      <a className={`sidebar-nav${scanActive ? ' sidebar-nav-active' : ''}`} href={href.scan()} aria-current={scanActive ? 'page' : undefined}>
        Daily scan
      </a>
      <div className="sidebar-head">
        <h2 className="sidebar-title">Reports</h2>
        {list && (
          <span className="sidebar-count" title={list.next ? 'More are stored: load them below' : undefined}>
            {reports.length}
            {list.next ? '+' : ''}
          </span>
        )}
      </div>
      {showFilter && (
        <input
          className="input sidebar-filter"
          type="search"
          placeholder="Filter by page"
          aria-label="Filter reports by page address or report id"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <label className="sidebar-toggle muted" title="The daily scan saves about 50 reports a day; the Daily scan view links each one">
        <input type="checkbox" checked={showScans} onChange={(event) => toggleScans(event.target.checked)} /> Show scan reports
      </label>
      {error && <p className="muted">{error.message}</p>}
      {list && reports.length === 0 && (
        <p className="muted">
          {search
            ? 'No report matches.'
            : // Hidden scan reports must not look like nothing saved (code review #3).
              `Pages you measure are saved here.${showScans ? '' : ' Daily scan reports are hidden: tick Show scan reports above.'}`}
        </p>
      )}

      {groups.map((group) => (
        <section key={group.host} className="host-group">
          <h3 className="host-name" title={group.host}>
            {group.host}
          </h3>
          <ul className="report-list">
            {group.reports.map((report) => (
              <li key={report.reportId}>
                <ReportLink report={report} active={report.reportId === activeId} />
              </li>
            ))}
          </ul>
        </section>
      ))}

      {list?.next && (
        <button type="button" className="button button-quiet sidebar-more" onClick={loadMore} disabled={loadingMore} aria-busy={loadingMore}>
          {loadingMore ? 'Loading' : 'Load more'}
        </button>
      )}
    </aside>
  );
}

function ReportLink({ report, active }: { report: ReportRow; active: boolean }) {
  const score = Math.round(report.score);
  const partial = report.runsSucceeded < report.runsRequested;
  const failing =
    report.targetsTotal > 0 ? `${report.targetsFailing} of ${report.targetsTotal} targets failing` : 'no targets graded';
  return (
    <a
      className={`report-link${active ? ' is-active' : ''}`}
      href={href.report(report.reportId)}
      aria-current={active ? 'page' : undefined}
      title={`${report.url}\n${report.reportId}\n${failing}`}
    >
      <span className="report-main">
        <span className="report-path">{pathOf(report.url)}</span>
        <span className="report-meta">
          {report.strategy === 'mobile' ? 'Mobile' : 'Desktop'}, {formatWhen(measuredAt(report.reportId, report.generatedAt))}
          {partial ? `, ${report.runsSucceeded}/${report.runsRequested} runs` : ''}
        </span>
      </span>
      <span className={`report-score text-${scoreBand(score)}`} aria-label={`Score ${score}`}>
        {score}
      </span>
    </a>
  );
}
