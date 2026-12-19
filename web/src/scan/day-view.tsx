import { useEffect, useRef, useState, type ReactNode } from 'react';
import { type ApiError } from '../api';
import { href } from '../router';
import { useApi } from '../use-api';
import { Results } from './results-table';
import { type DayState } from './shared';

/**
 * Browsing the daily scan by day: a day picker beside the Results heading, which names the day the
 * table shows and steps to the scan day before or after it, and one past day's results, read only.
 * Each past day has its own link (#/scan/YYYY-MM-DD).
 */

/** Opens a day: today's is the live view, with its Run now and Retry. */
const dayHref = (date: string, today: string | null) => (date === today ? href.scan() : href.scanDay(date));

/**
 * A whole date the field may open. While a year is typed the field already holds a full value
 * ("0002-12-16" after the first digit), so a year under 1000 is still being typed.
 */
const fullDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) >= 1000;

/** How long the date field waits after the last key or arrow press before it opens the day. */
const PICK_WAIT_MS = 600;

/** The browser's IST date: the picker's today until the server's answer names it (code review 8, #2). */
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Focus to give back when the picker swaps the view (the live view to a past day, or back), which
 * builds a new picker: the control that had it, from which view, and when (code review 8, #1). The new
 * picker focuses the same control, or the date field when that step has no scan, and only while the
 * focus is lost: a press elsewhere meanwhile wins.
 */
let handoff: { to: 'earlier' | 'input' | 'later'; fromLive: boolean; at: number } | null = null;
const HANDOFF_MS = 5000;

/** A 14px chevron, drawn in the text colour so the step's hover and rest states colour it. */
function Chevron({ back }: { back: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <path d={back ? 'M8.5 3.5 5 7l3.5 3.5' : 'M5.5 3.5 9 7l-3.5 3.5'} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A step to the scan day before or after, or a resting arrow when there is none. */
function Step({ to, today, label, live }: { to: string | null; today: string; label: 'earlier' | 'later'; live: boolean }) {
  const glyph = <Chevron back={label === 'earlier'} />;
  if (!to) {
    return (
      <span className="button button-quiet button-compact scan-day-step is-off" title={`No ${label} scan`}>
        {glyph}
        <span className="visually-hidden">No {label} scan</span>
      </span>
    );
  }
  return (
    <a
      className="button button-quiet button-compact scan-day-step"
      href={dayHref(to, today)}
      title={`${label[0]!.toUpperCase()}${label.slice(1)} scan: ${to}`}
      onClick={() => {
        if (live || dayHref(to, today) === href.scan()) handoff = { to: label, fromLive: live, at: Date.now() };
      }}
    >
      {glyph}
      <span className="visually-hidden">
        {label[0]!.toUpperCase()}
        {label.slice(1)} scan, {to}
      </span>
    </a>
  );
}

/**
 * The day picker: ‹ the scan day before, the date field, the scan day after ›, and, on a past day,
 * a way back to the latest scan. `today` is null while the first answer is still on its way.
 */
export function DayBar({
  date,
  today,
  previous,
  next,
  first,
  live = false,
}: {
  /** The day the table shows. */
  date: string;
  today: string | null;
  previous: string | null;
  next: string | null;
  first: string | null;
  /** The live view: it already shows the latest scan. */
  live?: boolean;
}) {
  // The field edits a draft: opening a day on every change would jump pages while a date is typed
  // or stepped with the arrow keys (code review #1). It opens on Enter, on leaving the field, or
  // once the field has been still for PICK_WAIT_MS, which also covers a pick in the calendar.
  const [draft, setDraft] = useState(date);
  useEffect(() => setDraft(date), [date]);
  // Today, also before the server's answer or after a failed one: picking today then opens the live
  // view, not a read-only copy of today (code review 8, #2).
  const now = today ?? istToday();
  const navRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const open = (value: string) => {
    if (!fullDay(value) || value === date) return;
    const target = dayHref(value, now);
    // Already open: today picked in the live view before today's scan has run, so the table still
    // shows the last scan. Put the field back on the day the table shows (code review 2, #2). Checked
    // by route, not by the hash's text: #/scan/ and #scan open the live view too (code review 3, #3).
    if (live && target === href.scan()) {
      setDraft(date);
      return;
    }
    // The view swaps: the field keeps the focus it has now (Enter, or the field still), never takes it
    // back after a blur (code review 8, #1).
    if ((live || target === href.scan()) && document.activeElement === inputRef.current) handoff = { to: 'input', fromLive: live, at: Date.now() };
    location.hash = target;
  };
  useEffect(() => {
    if (draft === date) return;
    const timer = setTimeout(() => open(draft), PICK_WAIT_MS);
    return () => clearTimeout(timer);
    // `open` reads date, today and live; a new date resets the draft, and live never changes in one picker.
  }, [draft, date, now]);
  // The focus the picker in the other view had when it swapped the view (code review 8, #1).
  useEffect(() => {
    const given = handoff;
    if (!given || given.fromLive === live) return;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (!lost || Date.now() - given.at > HANDOFF_MS) {
      handoff = null;
      return;
    }
    const [earlier, , later] = Array.from(navRef.current?.children ?? []);
    const step = given.to === 'earlier' ? earlier : given.to === 'later' ? later : undefined;
    if (step instanceof HTMLAnchorElement) step.focus();
    // The field: asked for, or the step has no scan on the day now shown (once that day is known).
    else if (given.to === 'input' || today !== null) inputRef.current?.focus();
    else return;
    handoff = null;
  });
  // Whether the field is being left with Tab or Shift+Tab (set by the key, cleared by any press of the
  // pointer in the bar): leaving with the keyboard commits a typed day even onto a step, while a click
  // on a step or Latest goes where that control says (code review 6, #1).
  const tabbing = useRef(false);
  return (
    <nav
      ref={navRef}
      className="scan-day-bar"
      aria-label="Scan days"
      onPointerDown={() => {
        tabbing.current = false;
      }}
    >
      <Step to={previous} today={now} label="earlier" live={live} />
      <input
        ref={inputRef}
        className="input scan-day-input"
        type="date"
        aria-label="Scan day"
        value={draft}
        min={first ?? undefined}
        max={now}
        // A cleared or half-typed date is empty or not a full day: nothing opens.
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => {
          // A step or Latest in this bar pressed with the pointer: that control has a day of its own, so
          // the typed day is dropped, not opened under it (code review 5, #1). Left with Tab, or for
          // anywhere else, a whole day opens (code review 6, #1); a cleared or half-typed one gives way to
          // the day shown (code review 3, #2).
          const viaTab = tabbing.current;
          tabbing.current = false;
          const to = event.relatedTarget;
          if (!viaTab && to instanceof Node && event.currentTarget.parentElement?.contains(to)) setDraft(date);
          else if (fullDay(draft)) open(draft);
          else setDraft(date);
        }}
        onKeyDown={(event) => {
          // Tab also moves between the field's own day, month and year parts: the flag only matters on
          // the Tab that leaves the field, and any key or press after it clears it.
          tabbing.current = event.key === 'Tab';
          if (event.key === 'Enter') open(draft);
        }}
      />
      <Step to={next} today={now} label="later" live={live} />
      {!live && (
        <a className="button button-quiet button-compact scan-day-latest" href={href.scan()}>
          Latest
        </a>
      )}
    </nav>
  );
}

/** A time of the day the picker names; a time on another day (a scan that ran past midnight) keeps its date. */
function clock(iso: string | null, day: string): string {
  if (!iso) return '—';
  const at = new Date(iso);
  // Scan days are IST dates, so the time is shown in IST too, whatever the browser's zone (code review 2, #6).
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  const istDay = new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  return istDay === day ? time : `${at.toLocaleDateString([], { timeZone: 'Asia/Kolkata' })} ${time}`;
}

/** One line on how a past day's scan ran, under the Results heading. The picker already names the day. */
function RunSummary({ run }: { run: NonNullable<DayState['run']> }) {
  const how = run.trigger === 'manual' ? `Run now by ${run.startedBy}` : 'Scheduled scan';
  const end =
    run.status === 'running' ? 'still running' : run.status === 'stopped' ? 'stopped when a newer scan started' : `finished ${clock(run.finishedAt, run.scanId)}`;
  return (
    <p className="scan-results-summary muted">
      {how}, started {clock(run.startedAt, run.scanId)}, {end}. {run.done} of {run.total} items done{run.failed > 0 ? `, ${run.failed} failed` : ''}.
    </p>
  );
}

/**
 * One past scan day, read only: no Run now, Retry, settings or page list, and no refresh. Moving to
 * another day keeps this day's rows on screen, dimmed, until the new day arrives.
 */
export function PastDay({ date }: { date: string }) {
  const [version, setVersion] = useState(0);
  const day = useApi<DayState>(`/scan/day/${date}`, version);
  const data = day.data;
  // The first scan day, kept across a failed load (which drops `data`), so the field keeps its min (code review 8, #2).
  const [firstSeen, setFirstSeen] = useState<string | null>(null);
  useEffect(() => {
    if (data?.days.first) setFirstSeen(data.days.first);
  }, [data]);
  // The day asked for, once it has arrived; until then the rows on screen are the last day's.
  const current = data && data.date === date ? data : null;
  // The last failure, with the day it was for. It stays on screen while Try again runs, so the button
  // keeps keyboard focus instead of giving way to "Loading" (code review 5, #5), and it is forgotten
  // once its day arrives.
  const [failure, setFailure] = useState<{ date: string; error: ApiError } | null>(null);
  useEffect(() => {
    // useApi ignores an answer for a path it has left, so an error that arrives is this date's.
    if (day.error) setFailure({ date, error: day.error });
  }, [day.error]);
  // Another day's failure is forgotten once the date changes, so coming back to a failed day while the
  // day between loads shows "Loading", not that old failure as a retry (regression check of code review
  // 6). The first render for the new date still has it, which the stale check below needs.
  useEffect(() => setFailure((last) => (last && last.date !== date ? null : last)), [date]);
  useEffect(() => {
    if (current) setFailure(null);
  }, [current]);
  // On the first render for a new day, useApi still holds the last day's error until its effect runs:
  // that error is known by being the one recorded for another day, and is not shown under this day's
  // date (code review 6, #4).
  const staleError = day.error !== undefined && failure?.error === day.error && failure.date !== date;
  const error = staleError ? null : (day.error ?? (day.loading && failure?.date === date ? failure.error : null));
  const bar = (
    <DayBar
      date={date}
      today={data?.today ?? null}
      // While the next day loads, a step stays a link only when it names the day loading: the step just
      // pressed keeps keyboard focus (a resting step is a span, and swapping it out dropped focus to the
      // page; code review 3, #1), and pressing it again does nothing. The other step rests until the day
      // arrives, since the last day's neighbour on that side is not this day's (code review 4, #1).
      previous={current ? current.days.previous : data?.days.previous === date ? date : null}
      next={current ? current.days.next : data?.days.next === date ? date : null}
      first={data?.days.first ?? firstSeen}
    />
  );

  let empty: ReactNode = null;
  // What a screen reader hears when the day changes, from the one status line in the heading row:
  // focus stays on the step or the field, so the panel's change is otherwise silent (code review 5, #4).
  let status = '';
  if (error) {
    // A dropped tunnel or a date that is not a real day: say so, with a way on (code review #3).
    const message = error.code === 'BAD_DATE' ? `${date} is not a date. Pick another day.` : `Could not load ${date}: ${error.message}`;
    // While Try again runs the alert stays; the status line says so, so the outcome is announced even
    // when the retry fails with the same message (code review 6, #3).
    status = day.loading ? `Trying ${date} again` : message;
    empty = (
      <>
        <p className="alert alert-warn">{message}</p>
        {/* Asking again cannot mend an impossible date (design review #8). */}
        {error.code !== 'BAD_DATE' && (
          // aria-disabled, not disabled: a disabled button loses focus at once, which is what this keeps.
          <button
            className="button button-compact"
            type="button"
            aria-disabled={day.loading}
            aria-busy={day.loading}
            onClick={() => {
              if (!day.loading) setVersion((value) => value + 1);
            }}
          >
            {day.loading ? 'Trying again' : 'Try again'}
          </button>
        )}
      </>
    );
  } else if (!current && !data?.results.length) {
    // Nothing to dim while the day loads (first load, or leaving a day with no rows): say so (code review 2, #4).
    status = `Loading ${date}`;
    empty = <p className="muted">Loading</p>;
  } else if (!current) {
    status = `Loading ${date}`;
  } else if (date > current.today) {
    status = `${date} is in the future.`;
    empty = <p className="muted">{status}</p>;
  } else if (!current.run) {
    status = `No scan ran on ${date}.`;
    const { previous, next } = current.days;
    empty = (
      <p className="muted">
        No scan ran on {date}.
        {(previous || next) && ' Nearest: '}
        {previous && <a href={dayHref(previous, current.today)}>{previous}</a>}
        {previous && next && ' or '}
        {next && <a href={dayHref(next, current.today)}>{next === current.today ? 'today' : next}</a>}
        {(previous || next) && '.'}
      </p>
    );
  } else if (current.results.length === 0) {
    status = `${date}: this scan measured no pages.`;
    empty = <p className="muted">This scan measured no pages.</p>;
  } else {
    status = `${date}: ${current.results.length} page${current.results.length === 1 ? '' : 's'}.`;
  }

  return (
    <Results
      // Rows stay only while they are the last day's and the next one is loading, never under an error.
      results={empty ? [] : (data?.results ?? [])}
      rowsDay={data?.date}
      controls={
        <>
          {bar}
          {/* Always on the page, so a change of its text is announced. */}
          <p className="visually-hidden" role="status">
            {status}
          </p>
        </>
      }
      summary={current?.run ? <RunSummary run={current.run} /> : null}
      busy={!current && day.loading}
      empty={empty}
    />
  );
}
