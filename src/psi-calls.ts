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
/** /health waits this long for the count, then answers without it. */
export const PSI_CALLS_READ_MS = 1_000;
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
  private lastWarnAt = 0;

  constructor(private readonly options: PsiCallCounterOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private db(): string {
    return this.options.db?.() ?? getDBName();
  }

  /** Counts one HTTP request to PSI. It returns at once and never throws: the write runs on its own. */
  count(): void {
    void this.add(this.now()).catch((error: unknown) => this.warnSometimes(error));
  }

  /** Adds one request to its India day; resolves once stored. */
  async add(at: Date): Promise<void> {
    const write = () =>
      increment<PsiCallDay>(this.db(), PSI_CALLS_COLLECTION, { _id: istDate(at) }, { calls: 1 }, { max: { updatedAt: at } }, { upsert: true });
    try {
      await write();
    } catch (error) {
      // Two first requests of a day at once: MongoDB 3.6 does not retry the upsert that lost on _id.
      // The day exists now, so the second try adds to it.
      if ((error as { code?: unknown } | null)?.code !== 11000) throw error;
      await write();
    }
  }

  /** The requests counted for the India day of `at` (today by default); 0 before the first. */
  async calls(at: Date = this.now()): Promise<number> {
    const doc = await findOne<PsiCallDay>(this.db(), PSI_CALLS_COLLECTION, { _id: istDate(at) });
    return doc?.calls ?? 0;
  }

  /** Today's count for /health, or null when it cannot be read within PSI_CALLS_READ_MS. */
  async todayOrNull(timeoutMs = PSI_CALLS_READ_MS): Promise<number | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      return await Promise.race([this.calls().catch(() => null), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private warnSometimes(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = now;
    this.options.warn(`could not count a PSI request (the measurement goes on): ${error instanceof Error ? error.message : String(error)}`);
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
