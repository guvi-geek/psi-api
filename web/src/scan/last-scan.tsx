import { useState } from 'react';
import { when, type Cell, type ScanState } from './shared';

/** The last scan panel: when it ran, how far it got, and the one action that fits it (Run now or Retry). */

export function LastScan({ data, onRun, onRetry }: { data: ScanState; onRun: () => Promise<boolean>; onRetry: () => Promise<boolean> }) {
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
      {(data.lateScans ?? []).map((late) => (
        <p key={late.scanId} className="alert alert-warn">
          Late: the scan for {late.scanId} was not done in time.{' '}
          {late.issueUrl && (
            <a href={late.issueUrl} target="_blank" rel="noreferrer">
              Issue #{late.issueNumber}
            </a>
          )}
        </p>
      ))}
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
