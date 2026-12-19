'use client';

import { useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { useApi } from './use-api';
import { type ScanState, type Page } from './scan/shared';
import { LastScan } from './scan/last-scan';
import { Pages } from './scan/pages-panel';
import { Results } from './scan/results-table';
import { Settings } from './scan/settings-panel';
import { DayBar, PastDay } from './scan/day-view';

/**
 * The daily scan (#20): its settings and on/off switch, the last scan, one row of
 * results per page, and the page list. The server runs the scan; this only reads
 * it and changes its settings and pages.
 */

const REFRESH_MS = 20_000;

/** `date`: one past scan day, read only. Missing: the live view of the last scan. */
export function ScanView({ date }: { date?: string }) {
  if (date) {
    return (
      <section className="page page-wide scan">
        <h1 className="page-title">Daily scan</h1>
        <PastDay date={date} />
      </section>
    );
  }
  return <LiveScan />;
}

function LiveScan() {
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
              onTagReports={() => api<{ found: number; tagged: number }>('/scan/tag-reports', { method: 'POST', body: '{}' })}
            />
            <LastScan
              data={data}
              onRun={() => act(() => api('/scan/run', { method: 'POST', body: '{}' }))}
              onRetry={() => act(() => api('/scan/retry', { method: 'POST', body: '{}' }))}
            />
          </div>
          <Results
            results={data.results}
            // The picker names the day the table shows: the last scan's, which is yesterday's until today's starts.
            controls={<DayBar date={data.lastRun?.scanId ?? data.today} today={data.today} previous={data.days?.previous ?? null} next={null} first={data.days?.first ?? null} live />}
          />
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
