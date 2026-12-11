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
}

export const DEFAULT_ISSUES_REPO = 'guvi-geek/psi-api';
export const DROP_LABEL = 'perf-drop';
/** The website (qwik-guvi) and the branch it deploys from. */
export const DEFAULT_CHANGES: ChangesRepo = { repo: 'guvi-geek/qwik-guvi', branch: 'main' };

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
 * A malformed value throws: the server then turns only the issue flow off and says why.
 */
export function issueClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): IssueClient | null {
  const token = env.GITHUB_ISSUES_TOKEN?.trim();
  if (!token) return null;
  // "@name" is how people write a login: take it as the login.
  const assignee = env.GITHUB_ISSUES_ASSIGNEE?.trim().replace(/^@/, '') || null;
  if (assignee !== null && !LOGIN.test(assignee)) throw new Error(`GITHUB_ISSUES_ASSIGNEE must be a GitHub login, not "${assignee}"`);
  const changes: ChangesRepo = {
    repo: env.GITHUB_CHANGES_REPO?.trim() || DEFAULT_CHANGES.repo,
    branch: env.GITHUB_CHANGES_BRANCH?.trim() || DEFAULT_CHANGES.branch,
  };
  if (!REPO.test(changes.repo)) throw new Error(`GITHUB_CHANGES_REPO must be owner/name, not "${changes.repo}"`);
  if (!BRANCH.test(changes.branch)) throw new Error(`GITHUB_CHANGES_BRANCH must be a branch name, not "${changes.branch}"`);
  return new GitHubIssues(token, env.GITHUB_ISSUES_REPO?.trim() || DEFAULT_ISSUES_REPO, fetchImpl, { assignee, changes });
}

export class GitHubIssues implements IssueClient {
  readonly assignee: string | null;
  readonly changes: ChangesRepo;

  constructor(
    private readonly token: string,
    readonly repo: string,
    private readonly fetchImpl: typeof fetch = fetch,
    options: { assignee?: string | null; changes?: ChangesRepo } = {},
  ) {
    if (!REPO.test(repo)) throw new Error(`GITHUB_ISSUES_REPO must be owner/name, not "${repo}"`);
    this.assignee = options.assignee ?? null;
    this.changes = options.changes ?? DEFAULT_CHANGES;
  }

  private async call<T>(method: string, path: string, body: unknown): Promise<T> {
    const response = await this.fetchImpl(`https://api.github.com/repos/${this.repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'psi-api-daily-scan',
        'x-github-api-version': '2022-11-28',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      // GitHub's message only: never the request, which carries the token.
      const detail = ((await response.json().catch(() => null)) as { message?: string } | null)?.message ?? response.statusText;
      throw new GitHubError(response.status, `GitHub ${method} ${path}: ${response.status} ${detail}`);
    }
    return (await response.json()) as T;
  }

  async open(title: string, body: string, labels: string[], assignees: string[] = []) {
    const create = (withLabels: string[], withAssignees: string[]) =>
      this.call<{ number: number; html_url: string }>('POST', '/issues', {
        title,
        body,
        ...(withLabels.length ? { labels: withLabels } : {}),
        ...(withAssignees.length ? { assignees: withAssignees } : {}),
      });
    const refused = (error: unknown) => error instanceof GitHubError && error.status === 422;
    let issue: { number: number; html_url: string };
    let assigned = assignees.length > 0;
    try {
      issue = await create(labels, assignees);
    } catch (error) {
      // GitHub refuses the whole issue (422) over a login it cannot assign or a label the token may not create.
      // Drop them one at a time, the assignee first, rather than lose the drop.
      if (!refused(error) || (labels.length === 0 && assignees.length === 0)) throw error;
      if (assignees.length > 0) {
        assigned = false;
        try {
          issue = await create(labels, []);
        } catch (second) {
          if (!refused(second) || labels.length === 0) throw second;
          issue = await create([], []);
        }
      } else {
        issue = await create([], []);
      }
    }
    return { number: issue.number, url: issue.html_url, ...(assignees.length ? { assigned } : {}) };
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
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}
