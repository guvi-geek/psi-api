/**
 * The GitHub issues the daily scan opens and closes (#20). The server passes the
 * real client; tests pass their own. Without GITHUB_ISSUES_TOKEN there is none,
 * and the issue flow is off: drops still show in the UI.
 */

export interface IssueClient {
  /** The repository issues go to, `owner/name`. */
  readonly repo: string;
  open(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  comment(number: number, body: string): Promise<void>;
  close(number: number): Promise<void>;
  /** The issue's state on GitHub, to notice one closed by hand. Optional: test clients may leave it out. */
  state?(number: number): Promise<'open' | 'closed'>;
}

export const DEFAULT_ISSUES_REPO = 'guvi-geek/psi-api';
export const DROP_LABEL = 'perf-drop';

/** The client from GITHUB_ISSUES_TOKEN and GITHUB_ISSUES_REPO, or null when the token is not set. */
export function issueClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): IssueClient | null {
  const token = env.GITHUB_ISSUES_TOKEN?.trim();
  if (!token) return null;
  return new GitHubIssues(token, env.GITHUB_ISSUES_REPO?.trim() || DEFAULT_ISSUES_REPO, fetchImpl);
}

export class GitHubIssues implements IssueClient {
  constructor(
    private readonly token: string,
    readonly repo: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`GITHUB_ISSUES_REPO must be owner/name, not "${repo}"`);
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

  async open(title: string, body: string, labels: string[]) {
    const create = (withLabels: string[]) =>
      this.call<{ number: number; html_url: string }>('POST', '/issues', { title, body, ...(withLabels.length ? { labels: withLabels } : {}) });
    let issue: { number: number; html_url: string };
    try {
      issue = await create(labels);
    } catch (error) {
      // A label the token may not create: open the issue without it rather than lose the drop.
      if (!(error instanceof GitHubError) || error.status !== 422 || labels.length === 0) throw error;
      issue = await create([]);
    }
    return { number: issue.number, url: issue.html_url };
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
