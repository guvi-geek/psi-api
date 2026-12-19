import { useEffect, useRef, useState, type RefObject } from 'react';
import { PAGE_SIZE, pageOf } from '../requests';

/** The types and helpers the daily scan view and its panels share (#20). */

export type Strategy = 'mobile' | 'desktop';

export interface Cell {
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
  /** `closed`: a past day whose own scan closed this issue (GET /scan/day); the live view shows open issues only. */
  issue: { issueNumber: number; issueUrl: string; closed?: boolean } | null;
}

export interface ScanState {
  today: string;
  settings: { enabled: boolean; timeIst: string; strategies: Strategy[]; runs: number; updatedAt: string | null; updatedBy: string | null };
  /** `offReason`: why the issue flow is off, in words (missing from an older server). */
  issues: { on: boolean; repo: string | null; offReason?: string | null };
  /** Open late-scan alerts: a day whose scan did not start, or stalled, past its deadline. Missing from an older server. */
  lateScans?: Array<{ scanId: string; issueNumber: number | null; issueUrl: string | null }>;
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
  /** The scan day before the one shown, and the first of all. Missing from an older server. */
  days?: { previous: string | null; first: string | null };
}

/** One scan day, read only (GET /scan/day/:date). `run` is null on a day with no scan. */
export interface DayState {
  date: string;
  today: string;
  run: (NonNullable<ScanState['lastRun']> & { done: number; failed: number }) | null;
  results: Array<{ url: string; group: 'A' | 'B' | null; mobile: Cell | null; desktop: Cell | null }>;
  days: { previous: string | null; next: string | null; first: string | null };
}

export interface Page {
  id: string;
  url: string;
  group: 'A' | 'B';
  active: boolean;
  updatedAt: string;
  updatedBy: string;
}

export const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
export const ms = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${Math.round(value)} ms`);

export function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}` || '/';
  } catch {
    return url;
  }
}

/**
 * One page of rows, 20 at a time as in the Requests tab. A page number left over
 * from a longer list lands on the last real page. After Previous or Next, the page
 * scrolls by however much the pager moved, so the buttons stay under the pointer.
 */
export function usePaged<T>(rows: T[]) {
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

export function Pager({ label, noun, paged }: { label: string; noun: [string, string]; paged: ReturnType<typeof usePaged<unknown>> }) {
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

export type ResultRow = ScanState['results'][number];

export type Group = 'A' | 'B';

export const GROUP_INFO: Record<Group, { name: string; about: string }> = {
  A: { name: 'Stable', about: 'Course and landing pages that stay for months.' },
  B: { name: 'Campaign', about: 'Campaign pages (/mlp/, /webinar/). SEO swaps them each month for the top 6 by GA4 key events.' },
};

export type PageChange = { group?: Group; active?: boolean };
