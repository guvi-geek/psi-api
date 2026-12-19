'use client';

import { useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { useApi } from './use-api';
import { type ScanState, type Page } from './scan/shared';
import { LastScan } from './scan/last-scan';
import { Pages } from './scan/pages-panel';
import { Results } from './scan/results-table';
import { Settings } from './scan/settings-panel';

/**
 * The daily scan (#20): its settings and on/off switch, the last scan, one row of
 * results per page, and the page list. The server runs the scan; this only reads
 * it and changes its settings and pages.
 */

const REFRESH_MS = 20_000;
/**
 * While the first answer is on its way, the Results frame keeps about the room its rows will take: the table's head,
 * then about a loaded row's height per page on group A's tab (rows with long errors are taller).
 */
const LOADING_HEAD_PX = 144;
const LOADING_ROW_PX = 92;
/** Rows to keep room for while the page list is not in yet either: about the usual count of key pages on group A. */
const LOADING_ROWS_GUESS = 5;

/**
 * Settings, Last scan and Results while /scan is still on its way (the page list below usually comes first): their
 * frames and headings at about their loaded size, so they fill in where they stand instead of pushing the page list down.
 */
function ScanLoading({ rows }: { rows: number | undefined }) {
  const loading = (
    <p className="loading-line">
      <span className="spinner spinner-small" aria-hidden="true" />
      Loading
    </p>
  );
  return (
    <>
      <div className="scan-top scan-loading">
        <div className="panel" aria-busy="true">
          <h2 className="panel-title">Settings</h2>
          {loading}
        </div>
        <div className="panel" aria-busy="true">
          <h2 className="panel-title">Last scan</h2>
          {loading}
        </div>
      </div>
      <div className="panel table-panel" aria-busy="true" style={{ minHeight: LOADING_HEAD_PX + (rows ?? LOADING_ROWS_GUESS) * LOADING_ROW_PX }}>
        <h2 className="panel-title">Results</h2>
        {loading}
      </div>
    </>
  );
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
        <ScanLoading rows={pageList?.pages.filter((page) => page.active && page.group === 'A').length} />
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
