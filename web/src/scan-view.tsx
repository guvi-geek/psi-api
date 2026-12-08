'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { href } from './router';
import { scoreBand } from './run';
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
  drop?: boolean;
  confirmed?: boolean | null;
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
  } | null;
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
      {!data ? (
        <p className="muted">Loading</p>
      ) : (
        <>
          <div className="scan-top">
            <Settings data={data} onSave={(body) => act(() => api('/scan/settings', { method: 'PUT', body: JSON.stringify(body) }))} />
            <LastScan data={data} onRun={() => act(() => api('/scan/run', { method: 'POST', body: '{}' }))} />
          </div>
          <Results data={data} />
        </>
      )}
      <Pages
        data={pages.data}
        onAdd={(url, group) => act(() => api('/scan/pages', { method: 'POST', body: JSON.stringify({ url, group }) }))}
        onChange={(id, change) => act(() => api(`/scan/pages/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(change) }))}
      />
    </section>
  );
}

function Settings({ data, onSave }: { data: ScanState; onSave: (body: Partial<ScanState['settings']>) => Promise<boolean> }) {
  const { settings } = data;
  const [timeIst, setTimeIst] = useState(settings.timeIst);
  useEffect(() => setTimeIst(settings.timeIst), [settings.timeIst]);
  const toggleStrategy = (strategy: Strategy) => {
    const next = settings.strategies.includes(strategy)
      ? settings.strategies.filter((entry) => entry !== strategy)
      : [...settings.strategies, strategy];
    if (next.length > 0) void onSave({ strategies: next });
  };
  return (
    <div className="panel">
      <h2 className="panel-title">Settings</h2>
      <div className="scan-settings">
        <label className="check">
          <input type="checkbox" checked={settings.enabled} onChange={(event) => void onSave({ enabled: event.target.checked })} />
          <span>
            <strong>{settings.enabled ? 'On' : 'Off'}</strong>: scan every day
          </span>
        </label>
        <form
          className="scan-time"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (timeIst !== settings.timeIst) void onSave({ timeIst });
          }}
        >
          <label className="field-label" htmlFor="scan-time">
            Time (IST)
          </label>
          <input id="scan-time" className="input" type="time" value={timeIst} onChange={(event) => setTimeIst(event.target.value)} required />
          <button className="button" type="submit" disabled={timeIst === settings.timeIst}>
            Save
          </button>
        </form>
        <div className="scan-strategies" role="group" aria-label="Strategies">
          {(['mobile', 'desktop'] as const).map((strategy) => (
            <label key={strategy} className="check" title={settings.strategies.length === 1 && settings.strategies.includes(strategy) ? 'At least one strategy is scanned.' : undefined}>
              <input
                type="checkbox"
                checked={settings.strategies.includes(strategy)}
                // The last strategy cannot be turned off: turn the scan off instead.
                disabled={settings.strategies.length === 1 && settings.strategies.includes(strategy)}
                onChange={() => toggleStrategy(strategy)}
              />
              <span>{strategy}</span>
            </label>
          ))}
        </div>
      </div>
      <p className="note">
        {settings.updatedBy ? `Changed by ${settings.updatedBy}, ${when(settings.updatedAt)}.` : 'Never changed: the defaults apply.'}{' '}
        {data.issues.on ? `Confirmed drops open issues in ${data.issues.repo}.` : 'The issue flow is off (no GITHUB_ISSUES_TOKEN): drops show here only.'}
      </p>
    </div>
  );
}

function LastScan({ data, onRun }: { data: ScanState; onRun: () => Promise<boolean> }) {
  const run = data.lastRun;
  const cells = data.results.flatMap((row) => [row.mobile, row.desktop]).filter((cell): cell is Cell => cell !== null && cell.status !== null);
  const count = (status: Cell['status']) => cells.filter((cell) => cell.status === status).length;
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
            <dd>{run.status === 'running' ? 'Running' : run.status === 'stopped' ? 'Stopped (a newer scan started)' : when(run.finishedAt)}</dd>
          </div>
          <div>
            <dt>Items</dt>
            <dd>
              {count('done')} done, {count('failed')} failed{run.status === 'running' ? `, ${count('queued') + count('running')} to go` : ''}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="muted">No scan yet.</p>
      )}
      <button className="button button-primary" type="button" disabled={ranToday} onClick={() => void onRun()} title={ranToday ? 'Today’s scan already ran.' : undefined}>
        Run now
      </button>
    </div>
  );
}

function Results({ data }: { data: ScanState }) {
  if (data.results.length === 0) return <p className="empty">No pages in the scan. Add them below.</p>;
  return (
    <div className="panel table-panel">
      <h2 className="panel-title">Results{data.lastRun ? `, ${data.lastRun.scanId}` : ''}</h2>
      <div className="table-scroll">
        <table className="table scan-table">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Group</th>
              <th scope="col">Mobile</th>
              <th scope="col">Desktop</th>
            </tr>
          </thead>
          <tbody>
            {data.results.map((row) => (
              <tr key={row.url}>
                <td>
                  <a href={row.url} target="_blank" rel="noreferrer" className="mono" title={row.url}>
                    {pathOf(row.url)}
                  </a>
                </td>
                <td>{row.group ?? '—'}</td>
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
    </div>
  );
}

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
          {cell.status === 'failed' ? `Failed${cell.error ? `: ${cell.error}` : ''}` : (cell.status ?? 'Not scanned')}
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
          {' '}
          ({Math.round(cell.scoreMin ?? score)}–{Math.round(cell.scoreMax ?? score)})
        </span>
        <span className={cell.verdict === 'FAIL' ? 'text-bad' : 'text-good'}> {cell.verdict}</span>
        {delta !== null && (
          <span className={cell.drop ? 'text-bad' : 'muted'} title={`Baseline ${Math.round(cell.baselineScore ?? 0)}`}>
            {' '}
            {delta > 0 ? '+' : ''}
            {delta} vs baseline
          </span>
        )}
      </div>
      <div className="muted">
        LCP {ms(cell.lcp)} · TBT {ms(cell.tbt)} · CLS {cell.cls === null || cell.cls === undefined ? '—' : cell.cls.toFixed(3)}
      </div>
      <div className="scan-links">
        {cell.reportId && <a href={href.report(cell.reportId)}>Report</a>}
        {cell.drop && <span className="text-bad">{dropLabel(cell)}</span>}
        {issue}
      </div>
    </div>
  );
}

/** What a drop means for this cell: with an issue open, each failing day is compared with the issue's baseline. */
function dropLabel(cell: Cell): string {
  if (cell.issue) return 'Still under the issue baseline';
  if (cell.confirmed === true) return 'Drop confirmed';
  if (cell.confirmed === false) return 'Drop not confirmed';
  return 'Drop, second run pending';
}

function Pages({
  data,
  onAdd,
  onChange,
}: {
  data: { pages: Page[]; groupBChangedAt: string | null } | undefined;
  onAdd: (url: string, group: 'A' | 'B') => Promise<boolean>;
  onChange: (id: string, change: { group?: 'A' | 'B'; active?: boolean }) => Promise<boolean>;
}) {
  const [url, setUrl] = useState('');
  const [group, setGroup] = useState<'A' | 'B'>('B');
  return (
    <div className="panel table-panel">
      <h2 className="panel-title">Pages</h2>
      <form
        className="scan-add"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!url.trim()) return;
          // Keep the address after a refusal (already listed, not measurable), so it can be fixed.
          void onAdd(url.trim(), group).then((ok) => ok && setUrl(''));
        }}
      >
        <input className="input" type="url" placeholder="https://www.guvi.in/mlp/…" aria-label="Page to add" value={url} onChange={(event) => setUrl(event.target.value)} required />
        <select className="input" aria-label="Group" value={group} onChange={(event) => setGroup(event.target.value as 'A' | 'B')}>
          <option value="A">Group A (stable)</option>
          <option value="B">Group B (campaign)</option>
        </select>
        <button className="button" type="submit">
          Add page
        </button>
      </form>
      <p className="note">Last Group B change: {data?.groupBChangedAt ? when(data.groupBChangedAt) : '—'}. A page turned off stays listed and is not scanned.</p>
      {data && (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Page</th>
                <th scope="col">Group</th>
                <th scope="col">Scanned</th>
                <th scope="col">Changed</th>
              </tr>
            </thead>
            <tbody>
              {data.pages.map((page) => (
                <tr key={page.id} className={page.active ? undefined : 'muted'}>
                  <td className="mono" title={page.url}>
                    {pathOf(page.url)}
                  </td>
                  <td>
                    <select
                      className="input"
                      aria-label={`Group of ${page.url}`}
                      value={page.group}
                      onChange={(event) => void onChange(page.id, { group: event.target.value as 'A' | 'B' })}
                    >
                      <option value="A">A</option>
                      <option value="B">B</option>
                    </select>
                  </td>
                  <td>
                    <button
                      className="button button-quiet"
                      type="button"
                      aria-pressed={page.active}
                      aria-label={`${page.active ? 'Turn off' : 'Turn on'} ${pathOf(page.url)}`}
                      onClick={() => void onChange(page.id, { active: !page.active })}
                    >
                      {page.active ? 'On: turn off' : 'Off: turn on'}
                    </button>
                  </td>
                  <td className="muted">
                    {page.updatedBy}, {when(page.updatedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
