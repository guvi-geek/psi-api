import { useState, type ReactNode } from 'react';
import { href } from '../router';
import { scoreBand } from '../run';
import { GROUP_INFO, ms, pathOf, usePaged, Pager, type Cell, type ScanState, type Group, type ResultRow } from './shared';

/** The results of the last scan: one tab per page group, one row per page, a cell per strategy. */

/** A row's drops: a cell under its baseline today, or with an issue still open (not one that day closed). */
const dropsIn = (rows: ResultRow[]) =>
  rows.filter((row) => [row.mobile, row.desktop].some((cell) => cell?.drop || (cell?.issue && !cell.issue.closed))).length;

/**
 * One scan day's results, one tab per group as in Pages. A tab names how many of its pages show a
 * drop. `controls` sit beside the heading (the day picker, which names the day shown); `summary` is
 * a line under it; `busy` dims the rows while another day loads, so the panel never flashes empty.
 */
export function Results({
  results,
  rowsDay,
  controls,
  summary,
  busy = false,
  empty = 'No pages in the scan. Add them below.',
}: {
  results: ScanState['results'];
  /** The day the rows on screen belong to (a past day's view). When it changes, a group tab with no rows that day gives way to the other. */
  rowsDay?: string;
  controls?: ReactNode;
  summary?: ReactNode;
  busy?: boolean;
  /** What the panel says when it has no rows: no pages, no scan that day, or why it could not load. */
  empty?: ReactNode;
}) {
  const [tab, setTab] = useState<Group>('A');
  const rowsOf = (group: Group) => results.filter((row) => (row.group ?? 'A') === group);
  // A new day's rows: Group B chosen on a day that had B pages, then a day with none, would show an empty
  // table while A has rows (code review 8, #5). Checked once per day, so a tab picked by hand stays.
  const [tabDay, setTabDay] = useState(rowsDay);
  if (rowsDay !== tabDay) {
    setTabDay(rowsDay);
    const other: Group = tab === 'A' ? 'B' : 'A';
    if (rowsOf(tab).length === 0 && rowsOf(other).length > 0) setTab(other);
  }
  return (
    <div className="panel table-panel scan-results">
      <div className="scan-results-head">
        <h2 className="panel-title">Results</h2>
        {controls}
      </div>
      {summary}
      {results.length === 0 ? (
        <div className="scan-results-empty">{empty}</div>
      ) : (
        // Busy on the rows only: a busy panel would also hold back the status line in its heading row (code review 7).
        <div className="scan-results-body" aria-busy={busy}>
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
      )}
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
    <a href={cell.issue.issueUrl} target="_blank" rel="noreferrer" className={`badge ${cell.issue.closed ? 'badge-good' : 'badge-bad'}`}>
      Issue #{cell.issue.issueNumber}
      {cell.issue.closed ? ' closed' : ''}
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
  if (cell.issue && !cell.issue.closed) return 'Still under the issue baseline';
  if (cell.confirmed === true) return 'Drop confirmed';
  if (cell.confirmed === false) return 'Drop not confirmed';
  // The second run never got a result: no issue opens. Retry can run it again once the scan is over.
  if (cell.confirmStatus === 'failed') return 'Drop, second run failed';
  if (cell.confirmStatus === 'skipped') return 'Drop, second run did not run';
  return 'Drop, second run pending';
}
