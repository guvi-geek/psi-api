/**
 * The GitHub issues the daily scan opens and closes (#20). The server passes the
 * real client; tests pass their own. Without GITHUB_ISSUES_TOKEN there is none,
 * and the issue flow is off: drops still show in the UI.
 */

/** Where the website's changes are, for the "what changed" link in a drop issue. */
export interface ChangesRepo {
  /** `owner/name`. */
  repo: string;
  branch: string;
}

export interface IssueClient {
  /** The repository issues go to, `owner/name`. */
  readonly repo: string;
  /** The GitHub login every new drop issue is assigned to; null or missing: none. */
  readonly assignee?: string | null;
  /** The repository and branch the drop issue's commit link points at; missing: DEFAULT_CHANGES. */
  readonly changes?: ChangesRepo;
  /** `assigned` is false when an assignee was asked for and GitHub refused it: the issue opened without one. */
  open(title: string, body: string, labels: string[], assignees?: string[]): Promise<{ number: number; url: string; assigned?: boolean }>;
  comment(number: number, body: string): Promise<void>;
  close(number: number): Promise<void>;
  /** The issue's state on GitHub, to notice one closed by hand. Optional: test clients may leave it out. */
  state?(number: number): Promise<'open' | 'closed'>;
  /**
   * The open issue, updated since `since`, whose title starts with `titlePrefix` (the lowest number if several).
   * Finds an issue GitHub made although its reply was lost. Optional: test clients may leave it out.
   */
  findOpen?(titlePrefix: string, since: Date, label?: string): Promise<{ number: number; url: string } | null>;
}

export const DEFAULT_ISSUES_REPO = 'guvi-geek/psi-api';
export const DROP_LABEL = 'perf-drop';
/** The website (qwik-guvi) and the branch it deploys from. */
export const DEFAULT_CHANGES: ChangesRepo = { repo: 'guvi-geek/qwik-guvi', branch: 'main' };
/** Pages of 100 findOpen reads at most: 2,000 open issues and pull requests updated since its date. */
export const FIND_OPEN_MAX_PAGES = 20;
/** A GitHub call with no answer in this time fails, so a hung GitHub never holds the daily scan's minute tick. */
export const GITHUB_TIMEOUT_MS = 30_000;

const REPO = /^[\w.-]+\/[\w.-]+$/;
/** A GitHub login: letters, digits and single hyphens, at most 39 characters. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
/** A branch name as it can stand in a URL path: no spaces, no `..`, no leading or trailing slash. */
const BRANCH = /^(?!\/)(?!.*\.\.)(?!.*\/$)[\w./-]+$/;

/**
 * The client from the host's settings, or null when GITHUB_ISSUES_TOKEN is not set. All but the token
 * are optional, and an empty one keeps what the scan did before it existed:
 * - GITHUB_ISSUES_REPO: where issues open (default guvi-geek/psi-api).
 * - GITHUB_ISSUES_ASSIGNEE: the owner's GitHub login, assigned to every new drop issue (default: none).
 * - GITHUB_CHANGES_REPO and GITHUB_CHANGES_BRANCH: the website's repository and branch, for the
 *   commit link in a drop issue (default guvi-geek/qwik-guvi, main).
 *
 * A malformed GITHUB_ISSUES_REPO throws: the server then turns the issue flow off and says why, since
 * there is nowhere to open issues. A malformed value in one of the three optional settings only costs
 * that extra: `warn` says so, and its default is used (no owner, guvi-geek/qwik-guvi, main), so drop
 * issues still open and close. A typo in an extra must never stop the issues themselves.
 */
export function issueClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  warn: (message: string) => void = () => undefined,
): IssueClient | null {
  const token = env.GITHUB_ISSUES_TOKEN?.trim();
  if (!token) return null;
  // "@name" is how people write a login: take it as the login.
  let assignee = env.GITHUB_ISSUES_ASSIGNEE?.trim().replace(/^@/, '') || null;
  if (assignee !== null && !LOGIN.test(assignee)) {
    warn(`GITHUB_ISSUES_ASSIGNEE must be a GitHub login, not "${assignee}": drop issues open without an owner`);
    assignee = null;
  }
  const changes: ChangesRepo = { ...DEFAULT_CHANGES };
  const repo = env.GITHUB_CHANGES_REPO?.trim();
  if (repo && REPO.test(repo)) changes.repo = repo;
  else if (repo) warn(`GITHUB_CHANGES_REPO must be owner/name, not "${repo}": the commit link uses ${DEFAULT_CHANGES.repo}`);
  const branch = env.GITHUB_CHANGES_BRANCH?.trim();
  if (branch && BRANCH.test(branch)) changes.branch = branch;
  else if (branch) warn(`GITHUB_CHANGES_BRANCH must be a branch name, not "${branch}": the commit link uses ${DEFAULT_CHANGES.branch}`);
  return new GitHubIssues(token, env.GITHUB_ISSUES_REPO?.trim() || DEFAULT_ISSUES_REPO, fetchImpl, { assignee, changes });
}

export class GitHubIssues implements IssueClient {
  readonly assignee: string | null;
  readonly changes: ChangesRepo;

  constructor(
    private readonly token: string,
    readonly repo: string,
    private readonly fetchImpl: typeof fetch = fetch,
    options: { assignee?: string | null; changes?: ChangesRepo; timeoutMs?: number } = {},
  ) {
    if (!REPO.test(repo)) throw new Error(`GITHUB_ISSUES_REPO must be owner/name, not "${repo}"`);
    this.assignee = options.assignee ?? null;
    this.changes = options.changes ?? DEFAULT_CHANGES;
    this.timeoutMs = options.timeoutMs ?? GITHUB_TIMEOUT_MS;
  }

  private readonly timeoutMs: number;

  private async call<T>(method: string, path: string, body: unknown): Promise<T> {
    // No answer in timeoutMs: a plain Error, not a GitHubError, so the caller treats it as "may have happened".
    const timedOut = (error: unknown) =>
      (error as { name?: string } | null)?.name === 'TimeoutError' ? new Error(`GitHub ${method} ${path}: no answer in ${this.timeoutMs / 1000} s`) : error;
    const response = await this.fetchImpl(`https://api.github.com/repos/${this.repo}${path}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'psi-api-daily-scan',
        'x-github-api-version': '2022-11-28',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch((error: unknown) => {
      throw timedOut(error);
    });
    if (!response.ok) {
      // GitHub's message and error fields only: never the request, which carries the token.
      const reply = (await response.json().catch(() => null)) as { message?: string; errors?: GitHubFieldError[] } | null;
      const detail = reply?.message ?? response.statusText;
      throw new GitHubError(response.status, `GitHub ${method} ${path}: ${response.status} ${detail}`, Array.isArray(reply?.errors) ? reply.errors : []);
    }
    return (await response.json().catch((error: unknown) => {
      throw timedOut(error);
    })) as T;
  }

  /**
   * Opens an issue. GitHub refuses the whole issue (422) over a login it cannot assign or a label it
   * cannot use, and its reply names which (checked against GitHub on a test repository: a login with
   * no access gives `field: "assignees"`, a bad label `resource: "Label"`). Only what it names is
   * dropped and the issue opened again, so a refused label does not cost a valid assignee. A reply
   * that names neither drops the assignee, then the label. At most 3 tries; the drop is never lost
   * to a refused extra.
   *
   * `assigned` comes from the assignees GitHub's reply lists, not from what was asked: GitHub also
   * drops an assignee without an error when the token cannot assign in the repository.
   */
  async open(title: string, body: string, labels: string[], assignees: string[] = []) {
    type Created = { number: number; html_url: string; assignees?: Array<{ login: string }> };
    const create = (withLabels: string[], withAssignees: string[]) =>
      this.call<Created>('POST', '/issues', {
        title,
        body,
        ...(withLabels.length ? { labels: withLabels } : {}),
        ...(withAssignees.length ? { assignees: withAssignees } : {}),
      });
    let withLabels = labels;
    let withAssignees = assignees;
    let issue: Created;
    for (let tries = 1; ; tries++) {
      try {
        issue = await create(withLabels, withAssignees);
        break;
      } catch (error) {
        if (!(error instanceof GitHubError) || error.status !== 422 || tries >= 3 || (withLabels.length === 0 && withAssignees.length === 0)) throw error;
        const named = refusedFields(error);
        let dropAssignees = named.assignees && withAssignees.length > 0;
        let dropLabels = named.labels && withLabels.length > 0;
        if (!dropAssignees && !dropLabels) {
          // GitHub named nothing this can drop: the assignee first, then the label.
          if (withAssignees.length > 0) dropAssignees = true;
          else dropLabels = true;
        }
        if (dropAssignees) withAssignees = [];
        if (dropLabels) withLabels = [];
      }
    }
    if (assignees.length === 0) return { number: issue.number, url: issue.html_url };
    // GitHub's reply lists the assignees it kept; a reply without the list (never GitHub's) falls back to what was sent.
    const kept = issue.assignees?.map((user) => user.login.toLowerCase());
    const assigned = kept ? assignees.every((login) => kept.includes(login.toLowerCase())) : withAssignees.length === assignees.length;
    return { number: issue.number, url: issue.html_url, assigned };
  }

  async comment(number: number, body: string) {
    await this.call('POST', `/issues/${number}/comments`, { body });
  }

  async state(number: number) {
    return (await this.call<{ state: 'open' | 'closed' }>('GET', `/issues/${number}`, undefined)).state;
  }

  async close(number: number) {
    await this.call('PATCH', `/issues/${number}`, { state: 'closed' });
  }

  /**
   * The lowest-numbered open issue updated since `since` whose title starts with `titlePrefix`, over every page. With
   * `label`, only issues carrying it, so a lookup over weeks reads fewer pages (item 8 third review #1).
   */
  async findOpen(titlePrefix: string, since: Date, label?: string) {
    type Listed = { number: number; html_url: string; title: string; pull_request?: unknown };
    const labels = label ? `&labels=${encodeURIComponent(label)}` : '';
    const matches: Listed[] = [];
    let complete = false;
    // Every page, not the first 100 only: a caller takes "none found" as "none exists", and an issue pushed off the
    // first page by newer ones would be left open for good (follow-up self-review #1). `since` bounds the walk; a page
    // of fewer than 100 is the last.
    for (let page = 1; page <= FIND_OPEN_MAX_PAGES; page++) {
      const query = `?state=open&since=${encodeURIComponent(since.toISOString())}&per_page=100${labels}&page=${page}`;
      const issues = await this.call<Listed[]>('GET', `/issues${query}`, undefined);
      // The list holds pull requests too; the title, not a label, so an issue opened without its label is found.
      matches.push(...issues.filter((issue) => !issue.pull_request && issue.title.startsWith(titlePrefix)));
      if (issues.length < 100) {
        complete = true;
        break;
      }
    }
    // Stopped at the page limit with nothing found: not known whether one exists further on. An error, not "none":
    // a caller that takes "none" as "none exists" would leave that issue open for good (item 5 self-review #4).
    if (!complete && matches.length === 0) {
      throw new Error(`GitHub GET /issues: more than ${FIND_OPEN_MAX_PAGES * 100} open issues since ${since.toISOString()}; stopped looking`);
    }
    const found = matches.sort((a, b) => a.number - b.number)[0];
    return found ? { number: found.number, url: found.html_url } : null;
  }
}

/** Which of an issue's extras a 422 reply names: the assignees, or a label. */
function refusedFields(error: GitHubError): { assignees: boolean; labels: boolean } {
  return {
    assignees: error.errors.some((entry) => entry.field === 'assignees' || entry.field === 'assignee'),
    labels: error.errors.some((entry) => entry.resource === 'Label' || entry.field === 'labels'),
  };
}

/** One entry of a 422 reply's `errors`, naming what GitHub refused. */
export interface GitHubFieldError {
  resource?: string;
  field?: string;
  code?: string;
  message?: string;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The 422 reply's `errors`: which field GitHub refused. Empty for other errors. */
    readonly errors: GitHubFieldError[] = [],
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}
