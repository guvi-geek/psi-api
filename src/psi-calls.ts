/**
 * The UI server's daily count of PSI requests (item 7). One document per India day in `psiCalls`,
 * `{ _id: 'YYYY-MM-DD', calls, updatedAt }` (the latest counted request's time), raised by `$inc` with upsert: every server process on the
 * database adds to the same day, so the count covers all of them. No index is needed beyond `_id`.
 * The CLI does not count: it never connects to MongoDB, so the number covers the server only.
 * Counting is not the measurement: a count that fails is logged and never fails or slows a run.
 */
import { findOne, getDBName, increment } from './db/mongo.js';
import { istDate } from './scan/rules.js';

export const PSI_CALLS_COLLECTION = 'psiCalls';
/** PSI's default daily quota per project. PSI_DAILY_QUOTA overrides it. */
export const DEFAULT_PSI_DAILY_QUOTA = 25_000;
/** How old the count kept in memory for /health may get before a new read starts in the background. */
export const PSI_CALLS_REFRESH_MS = 60_000;
/** A failing count logs at most this often, not once per request. */
const WARN_EVERY_MS = 10 * 60 * 1000;

interface PsiCallDay {
  _id: string;
  calls: number;
  updatedAt: Date;
}

export interface PsiCallCounterOptions {
  warn: (message: string) => void;
  now?: () => Date;
  db?: () => string;
}

export class PsiCallCounter {
  /** Per message, so failed counts and failed reads are each logged (verify review 19 Dec #1). */
  private lastWarnAt = new Map<string, number>();
  /**
   * Today's count, what /health shows: the stored count as last read, or as this process's last counted call left it,
   * whichever is larger. A day's count only goes up, so the larger is the newer (code review 19 Dec #5).
   */
  private cached: { day: string; calls: number; readAt: number } | null = null;
  private reading: Promise<void> | null = null;
  /** When the last read failed: /health tries again a minute later, not on every request (code review at 305588d, #2). */
  private failedAt = 0;

  constructor(private readonly options: PsiCallCounterOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private db(): string {
    return this.options.db?.() ?? getDBName();
  }

  /** Counts one request to PSI that may have used quota. It returns at once and never throws: the write runs on its own. */
  count(): void {
    void this.add(this.now()).catch((error: unknown) => this.warnSometimes('could not count a PSI request (the measurement goes on)', error));
  }

  /** Adds one request to its India day; resolves once stored. */
  async add(at: Date): Promise<void> {
    const write = () =>
      increment<PsiCallDay>(this.db(), PSI_CALLS_COLLECTION, { _id: istDate(at) }, { calls: 1 }, { max: { updatedAt: at } }, { upsert: true });
    let day: PsiCallDay | null;
    try {
      day = await write();
    } catch (error) {
      // Two first requests of a day at once: MongoDB 3.6 does not retry the upsert that lost on _id.
      // The day exists now, so the second try adds to it.
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      day = await write();
    }
    // This process's own call shows at once, as the count the write left: not a +1 on the copy, which a read in flight
    // may already include or may overwrite when it lands (code review 19 Dec #5). With no copy of the day yet (none,
    // or yesterday's), the write's count starts one; readAt 0 has today() read the day again for other processes'.
    if (!day) return;
    if (!this.cached || this.cached.day < day._id) this.cached = { day: day._id, calls: day.calls, readAt: 0 };
    else if (this.cached.day === day._id) this.cached.calls = Math.max(this.cached.calls, day.calls);
  }

  /** The requests counted for the India day of `at` (today by default); 0 before the first. */
  async calls(at: Date = this.now()): Promise<number> {
    const doc = await findOne<PsiCallDay>(this.db(), PSI_CALLS_COLLECTION, { _id: istDate(at) });
    return doc?.calls ?? 0;
  }

  /** Reads today's count into memory. One read at a time; it never rejects (a failed read keeps the old copy). */
  refresh(): Promise<void> {
    if (this.reading) return this.reading;
    const at = this.now();
    this.reading = this.calls(at)
      .then((calls) => {
        const day = istDate(at);
        // A read of an earlier day, landing after this process counted a call on a newer one, changes nothing.
        if (this.cached && this.cached.day > day) return;
        // Never lowered: a call this process counted while the read was on its way can be newer than the read.
        this.cached = { day, calls: this.cached?.day === day ? Math.max(this.cached.calls, calls) : calls, readAt: at.getTime() };
      })
      // Logged, as a failed count is: a count that cannot be read leaves /health at null, and the log says why
      // (code review 19 Dec #6).
      .catch((error: unknown) => {
        this.failedAt = at.getTime();
        this.warnSometimes("could not read today's PSI call count", error);
      })
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }

  /**
   * Today's count for /health, from memory: /health never waits on MongoDB (code review #2). A copy older than
   * PSI_CALLS_REFRESH_MS, or from an earlier day, starts a read in the background. Null until today has been read.
   */
  today(): number | null {
    const now = this.now();
    const day = istDate(now);
    const due = !this.cached || this.cached.day !== day || now.getTime() - this.cached.readAt >= PSI_CALLS_REFRESH_MS;
    if (due && now.getTime() - this.failedAt >= PSI_CALLS_REFRESH_MS) void this.refresh();
    return this.cached?.day === day ? this.cached.calls : null;
  }

  private warnSometimes(what: string, error: unknown): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(what) ?? 0) < WARN_EVERY_MS) return;
    this.lastWarnAt.set(what, now);
    try {
      this.options.warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // A logger that throws must not fail the count or the read.
    }
  }
}

/** PSI_DAILY_QUOTA, a whole number above 0. Unset uses the default; a bad value uses it too, with a warning. */
export function psiDailyQuotaFromEnv(env: Record<string, string | undefined>): { value: number; warning: string | null } {
  const raw = env.PSI_DAILY_QUOTA?.trim();
  if (!raw) return { value: DEFAULT_PSI_DAILY_QUOTA, warning: null };
  // Digits only: Number() would also take 1e4, 0x10 or 0b1 as whole numbers.
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(value) && value > 0) return { value, warning: null };
  return {
    value: DEFAULT_PSI_DAILY_QUOTA,
    warning: `PSI_DAILY_QUOTA is not a whole number above 0; using ${DEFAULT_PSI_DAILY_QUOTA}`,
  };
}
