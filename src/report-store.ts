/**
 * Where reports live. The CLI keeps them as files under data/ (FileStore); the
 * web UI's server keeps them in MongoDB (MongoStore, src/db/mongo-store.ts) so
 * the team shares one history. Everything that measures or reads a report goes
 * through this interface, so both stores hold and return exactly the same data.
 */
import path from 'node:path';
import type { AggregatedReport, NormalizedReport, Strategy } from './types.js';
import type { ReportCategories } from './categories.js';
import {
  dataDirForHost,
  getDataDir,
  listReports,
  loadCategories,
  loadReport,
  loadRuns,
  saveCategories,
  saveReport,
} from './storage.js';

/** What the report list (sidebar, GET /reports) shows for one report. */
export interface ReportSummary {
  reportId: string;
  /** `scan`: saved by the daily scan (see AggregatedReport.source). Missing: measured by hand. */
  source?: 'scan';
  host: string;
  url: string;
  strategy: Strategy;
  stat: AggregatedReport['stat'];
  generatedAt: string;
  runsRequested: number;
  runsSucceeded: number;
  score: number;
  lcp: number | null;
  meetsTarget: boolean | null;
  targetsFailing: number;
  targetsTotal: number;
}

/**
 * The report and its runs are stored, but its list entry is not (#19). The
 * report is saved; the server adds the missing entry within minutes.
 */
export class SummaryNotSavedError extends Error {
  constructor(
    readonly location: string,
    cause: unknown,
  ) {
    super(`its list entry could not be written: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'SUMMARY_NOT_SAVED';
  }
}

/**
 * A search that starts like a report id ("2026-11-27T10-…"), put in the id's own
 * case (capital T and Z, the rest lower case); null for any other search. Such a
 * search matches the start of the id, which the reportId index answers (#18).
 */
export function idPrefix(q: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(q)) return null;
  const chars = q.toLowerCase().split('');
  if (chars[10] === 't') chars[10] = 'T';
  if (chars[19] === 'z') chars[19] = 'Z';
  return chars.join('');
}

/**
 * Whether a search names a report by its id, so it finds a daily scan report even with scan reports
 * hidden: an id pasted from an issue. It must go past the date into the time ("2026-12-10T10…"). A bare
 * date ("2026-12-10") is how people look up a day's own measurements, and would otherwise bring in
 * that day's ~50 scan reports.
 */
export function namesReportId(q: string | undefined): boolean {
  const prefix = q ? idPrefix(q.trim()) : null;
  return prefix !== null && prefix.length > 'YYYY-MM-DDT'.length;
}

/** A list search that ran past its time limit. The server answers it with a 400. */
export class SearchTooSlowError extends Error {
  constructor(seconds: number) {
    super(`The search took longer than ${seconds} seconds. Search by the start of the report id, or a shorter part of the address.`);
    this.name = 'SEARCH_TOO_SLOW';
  }
}

/** One page of the report list. With none of these, every report. */
export interface ListOptions {
  /** At most this many. */
  limit?: number;
  /** Only reports older than this id: the last id of the previous page. */
  before?: string;
  /** Only reports whose page address contains this, ignoring case. */
  q?: string;
  /** Also the daily scan's reports. Left out by default: about 50 a day would bury the reports people measure. */
  scans?: boolean;
}

/** The list filter both stores apply, so a page reads the same from files and MongoDB. */
export function matchesList(summary: Pick<ReportSummary, 'reportId' | 'url' | 'source'>, options: ListOptions): boolean {
  if (options.before !== undefined && !(summary.reportId < options.before)) return false;
  // Daily scan reports only when asked for, as MongoStore filters them; a search that names a report id
  // finds its report either way (an id pasted from an issue is often a scan report's). A bare date does not.
  if (!options.scans && summary.source === 'scan' && !namesReportId(options.q)) return false;
  if (options.q) {
    // The start of the report id for a search shaped like one (#18), as MongoStore matches it.
    const prefix = idPrefix(options.q);
    if (prefix !== null) return summary.reportId.startsWith(prefix);
    // Otherwise the page address or the report id (which holds the strategy), ignoring case (#13).
    const needle = options.q.toLowerCase();
    if (!summary.url.toLowerCase().includes(needle) && !summary.reportId.toLowerCase().includes(needle)) return false;
  }
  return true;
}

export interface ReportStore {
  /** Store a new report, its runs and nothing else. Returns where it went, for the log. */
  saveReport(report: AggregatedReport, runs: NormalizedReport[]): Promise<{ reportId: string; location: string }>;
  /** Rewrite a stored report (a reanalysis). Its runs are left as they are. */
  updateReport(report: AggregatedReport): Promise<void>;
  saveCategories(report: Pick<AggregatedReport, 'reportId' | 'url'>, categories: ReportCategories): Promise<void>;
  loadReport(reportId: string): Promise<AggregatedReport | null>;
  loadRuns(reportId: string): Promise<NormalizedReport[] | null>;
  /** Null for a report measured before runs read every category. */
  loadCategories(reportId: string): Promise<ReportCategories | null>;
  /** Stored reports, newest first: every one, or one page of them. */
  listSummaries(options?: ListOptions): Promise<ReportSummary[]>;
  /**
   * Tags these reports' list entries as the daily scan's, so the report list leaves them out by
   * default. Update only. Returns how many entries it changed: a second run changes none. Missing
   * where a store cannot tag (the file store builds its list from the reports themselves).
   */
  tagScanReports?(reportIds: string[]): Promise<number>;
}

/** The host folder name data/ uses, so both stores group reports the same way. */
export function hostKey(url: string): string {
  return path.basename(dataDirForHost(url, '.'));
}

export function summarize(report: AggregatedReport, host = hostKey(report.url)): ReportSummary {
  const gaps = report.targets?.gaps ?? [];
  return {
    reportId: report.reportId,
    ...(report.source ? { source: report.source } : {}),
    host,
    url: report.url,
    strategy: report.strategy,
    stat: report.stat,
    generatedAt: report.generatedAt,
    runsRequested: report.runsRequested,
    runsSucceeded: report.runsSucceeded,
    score: report.headline.score,
    lcp: report.headline.metrics.lcp ?? null,
    meetsTarget: report.targets?.meetsTarget ?? null,
    targetsFailing: gaps.filter((gap) => !gap.meets).length,
    targetsTotal: gaps.length,
  };
}

/** Reports as files under data/<host>/<reportId>/: the CLI's store. */
export class FileStore implements ReportStore {
  /** Without a folder, every call reads PSI_DATA_DIR (or data/) at that moment. */
  constructor(private readonly dataDir?: string) {}

  private dir(): string {
    return this.dataDir ?? getDataDir();
  }

  async saveReport(report: AggregatedReport, runs: NormalizedReport[]) {
    const saved = await saveReport(report, runs, this.dir());
    return { reportId: saved.reportId, location: saved.dir };
  }

  async updateReport(report: AggregatedReport): Promise<void> {
    const runs = await loadRuns(report.reportId, this.dir());
    if (!runs) throw new Error(`no stored runs for "${report.reportId}"`);
    await saveReport(report, runs, this.dir());
  }

  saveCategories(report: Pick<AggregatedReport, 'reportId' | 'url'>, categories: ReportCategories) {
    return saveCategories(report, categories, this.dir());
  }

  loadReport(reportId: string) {
    return loadReport(reportId, this.dir());
  }

  loadRuns(reportId: string) {
    return loadRuns(reportId, this.dir());
  }

  loadCategories(reportId: string) {
    return loadCategories(reportId, this.dir());
  }

  async listSummaries(options: ListOptions = {}): Promise<ReportSummary[]> {
    const summaries: ReportSummary[] = [];
    for (const ref of await listReports(this.dir())) {
      if (options.limit !== undefined && summaries.length >= options.limit) break;
      if (options.before !== undefined && !(ref.reportId < options.before)) continue;
      const report = await loadReport(ref.reportId, this.dir());
      if (!report) continue;
      const summary = summarize(report, ref.host);
      if (matchesList(summary, options)) summaries.push(summary);
    }
    return summaries;
  }
}
