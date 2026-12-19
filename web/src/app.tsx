'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { type Health, type Targets } from './api';
import { href, useRoute, type Route } from './router';
import { ReportView } from './report-view';
import { RunForm } from './run-form';
import { RunView } from './run-view';
import { ScanView } from './scan-view';
import { Sidebar } from './sidebar';
import { useApi } from './use-api';

/**
 * `version` changes when a run finishes, so the PSI call count is read again then. It is also read again when you
 * come back to the tab and every minute while the tab is visible, as the daily scan's and other servers' calls change
 * it without a run here, and the day changes at midnight (code review #3; code review 19 Dec, nit 6).
 */
function HealthBadge({ version }: { version: number }) {
  const [refreshes, setRefreshes] = useState(0);
  useEffect(() => {
    // Coming back to a tab fires both visibilitychange and focus: one read for the two.
    let last = 0;
    const ask = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 1000) return;
      last = Date.now();
      setRefreshes((count) => count + 1);
    };
    const timer = setInterval(ask, 60_000);
    window.addEventListener('focus', ask);
    document.addEventListener('visibilitychange', ask);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', ask);
      document.removeEventListener('visibilitychange', ask);
    };
  }, []);
  // Both only grow, so their sum changes whenever either does.
  const asked = version + refreshes;
  // The server answers no count while its first read of the day (or since start) is still on its way: ask once more
  // shortly, so the badge does not stay "unavailable" until the next focus or run (code review 15 Dec #1).
  const [askedAgainFor, setAskedAgainFor] = useState<number | null>(null);
  const { data, error } = useApi<Health>('/health', asked * 2 + (askedAgainFor === asked ? 1 : 0));
  const notRead = typeof data?.psiDailyQuota === 'number' && typeof data.psiCallsToday !== 'number';
  useEffect(() => {
    if (!notRead || askedAgainFor === asked) return;
    const timer = setTimeout(() => setAskedAgainFor(asked), 2000);
    return () => clearTimeout(timer);
  }, [notRead, asked, askedAgainFor]);
  if (error) return <span className="badge badge-bad" title={error.message}>Server not responding</span>;
  if (!data) return <span className="badge">Connecting</span>;
  return (
    <>
      <PsiCallsToday health={data} />
      {!data.apiKeyConfigured && (
        <span className="badge badge-warn" title="Without PSI_API_KEY in .env, runs share Google's anonymous quota and usually fail with 429.">
          No API key
        </span>
      )}
    </>
  );
}

/**
 * Today's PSI requests against the daily quota (item 7). Nothing from a server that does not count them
 * (no quota in /health); "unavailable" when it counts but could not read the count in time.
 */
function PsiCallsToday({ health }: { health: Health }) {
  const calls = health.psiCallsToday;
  if (typeof health.psiDailyQuota !== 'number') return null;
  if (typeof calls !== 'number') {
    return (
      <span className="badge badge-warn psi-calls" title="The server counts its PSI calls, but has not read today's count yet: it is still loading, or the database could not be read (the server log says which). It is read again every minute while this tab is open, when you come back to it, or when a run finishes.">
        <span className="badge-lines">
          <span>PSI calls today:</span>
          <span>unavailable</span>
        </span>
      </span>
    );
  }
  return (
    <span
      className="badge psi-calls"
      title="PSI requests the servers on this database sent since midnight India time, retries included, but not a 429 refusal or a network error before Google answered (such a request usually never reached Google); the CLI's calls are not counted. Read again every minute while this tab is open, when you come back to it, or when a run finishes. Google's daily quota resets at midnight Pacific time (13:30 India time in winter, 12:30 in summer), so near the quota this count is a guide, not Google's own figure."
    >
      <span className="badge-lines">
        <span>PSI calls today:</span>
        <span>
          {calls.toLocaleString('en-US')} of {health.psiDailyQuota.toLocaleString('en-US')}
        </span>
      </span>
    </span>
  );
}

const BUDGET_ROWS: Array<{ key: keyof Targets['mobile']; label: string; unit: string }> = [
  { key: 'score', label: 'Score', unit: '' },
  { key: 'fcp', label: 'First contentful paint', unit: 'ms' },
  { key: 'lcp', label: 'Largest contentful paint', unit: 'ms' },
  { key: 'speedIndex', label: 'Speed index', unit: 'ms' },
  { key: 'tbt', label: 'Total blocking time', unit: 'ms' },
  { key: 'cls', label: 'Cumulative layout shift', unit: '' },
];

const FIELD_LABELS: Record<string, string> = { lcp: 'LCP', fcp: 'FCP', cls: 'CLS', inp: 'INP', ttfb: 'TTFB' };

function Home() {
  const { data } = useApi<Targets>('/targets');
  return (
    <section className="page">
      <h1 className="page-title">Measure a public page</h1>
      <p className="lede">
        Enter a page above. Each report runs it through PageSpeed Insights several times and keeps the median, the
        spread, and the targets it misses. Saved reports open from the list at no quota cost.
      </p>
      {data && (
        <div className="panel">
          <h2 className="panel-title">Targets every report is graded against</h2>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Metric</th>
                <th scope="col" className="num">Mobile</th>
                <th scope="col" className="num">Desktop</th>
              </tr>
            </thead>
            <tbody>
              {BUDGET_ROWS.map((row) => (
                <tr key={row.key}>
                  <td>{row.label}</td>
                  <td className="num">{`${data.mobile[row.key]}${row.unit}`}</td>
                  <td className="num">{`${data.desktop[row.key]}${row.unit}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="note">Set in config/targets.json. A score must reach the target; every other metric must stay under it.</p>
          {data.field && Object.keys(data.field).length > 0 && (
            <p className="note">
              Real users (CrUX) only:{' '}
              {Object.entries(data.field)
                .map(([key, value]) => `${FIELD_LABELS[key] ?? key} ${value}${key === 'cls' ? '' : 'ms'}`)
                .join(', ')}
              . These colour a report&apos;s Real users panel and never count toward its verdict.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Placeholder({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="page">
      <h1 className="page-title">{title}</h1>
      <p className="lede">{children}</p>
    </section>
  );
}

export function App() {
  // Before mount (and in the pre-rendered HTML) only the frame shows.
  return <Shell route={useRoute() ?? undefined} />;
}

function Shell({ route }: { route?: Route }) {
  // Bumped when a run ends, so the list picks up the new report.
  const [reportsVersion, setReportsVersion] = useState(0);
  const refreshReports = useCallback(() => setReportsVersion((version) => version + 1), []);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href={href.home()}>
          PSI - API
        </a>
        <RunForm />
        <div className="topbar-end">
          <HealthBadge version={reportsVersion} />
        </div>
      </header>
      <Sidebar activeId={route?.name === 'report' ? route.reportId : undefined} version={reportsVersion} scanActive={route?.name === 'scan'} />
      <main className="workspace" id="main">
        {route?.name === 'home' && <Home />}
        {route?.name === 'run' && <RunView jobId={route.jobId} onFinished={refreshReports} />}
        {route?.name === 'scan' && <ScanView />}
        {route?.name === 'report' && (
          <ReportView key={route.reportId} reportId={route.reportId} params={route.params} />
        )}
        {route?.name === 'missing' && (
          <Placeholder title="Page not found">
            Nothing lives at {route.path}. <a href={href.home()}>Go to the start page</a>.
          </Placeholder>
        )}
      </main>
    </div>
  );
}
