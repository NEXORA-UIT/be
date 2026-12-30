import { AppError } from '../../shared/errors/app.error.js';

const GITHUB_API = 'https://api.github.com';

export type GitHubRepoInfo = { fullName: string; defaultBranch: string; private: boolean };
export type GitHubCommit = {
  sha: string;
  message: string;
  url: string;
  authorName: string | null;
  authorAvatarUrl: string | null;
  date: string;
};
export type GitHubPullRequest = {
  number: number;
  title: string;
  body: string | null;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  authorName: string | null;
  authorAvatarUrl: string | null;
  branchName: string | null;
  updatedAt: string;
};

export function mapGitHubFailure(status: number): AppError {
  if (status === 401 || status === 403) {
    return new AppError(
      status === 403 ? 429 : 401,
      status === 403 ? 'GITHUB_RATE_LIMIT_OR_FORBIDDEN' : 'GITHUB_TOKEN_INVALID',
      'GitHub rejected the stored credentials or rate limit was hit',
    );
  }
  if (status === 404) return new AppError(404, 'GITHUB_NOT_FOUND', 'GitHub resource not found');
  return new AppError(502, 'GITHUB_UNAVAILABLE', `GitHub API returned HTTP ${status}`);
}

export type GitHubPullRequestDiff = {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  url: string;
  diff: string;
};

export interface GitHubApi {
  getRepo(token: string, fullName: string): Promise<GitHubRepoInfo>;
  listCommits(token: string, fullName: string, limit: number): Promise<GitHubCommit[]>;
  listPullRequests(token: string, fullName: string, limit: number): Promise<GitHubPullRequest[]>;
  getPullRequestDiff(
    token: string,
    fullName: string,
    pullNumber: number,
  ): Promise<GitHubPullRequestDiff>;
  createWebhook(
    token: string,
    fullName: string,
    url: string,
    secret: string,
  ): Promise<{ id: number }>;
  deleteWebhook(token: string, fullName: string, hookId: number): Promise<void>;
  getTree(
    token: string,
    fullName: string,
    branch: string,
    path: string,
  ): Promise<{ entries: { path: string; type: 'file' | 'dir' }[]; truncated: boolean }>;
  getFile(
    token: string,
    fullName: string,
    branch: string,
    path: string,
  ): Promise<{ content: string; size: number; url: string }>;
}

export function createGitHubApi(fetchImpl: typeof fetch = fetch): GitHubApi {
  async function call(token: string, path: string, init: RequestInit = {}) {
    let response: Response;
    try {
      response = await fetchImpl(`${GITHUB_API}${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'nexora-backend',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(504, 'GITHUB_UNAVAILABLE', 'Unable to reach GitHub API');
    }
    if (!response.ok) throw mapGitHubFailure(response.status);
    return response;
  }

  const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

  return {
    async getRepo(token, fullName) {
      const r = (await (await call(token, `/repos/${fullName}`)).json()) as {
        full_name: string;
        default_branch: string;
        private: boolean;
      };
      return { fullName: r.full_name, defaultBranch: r.default_branch, private: r.private };
    },
    async listCommits(token, fullName, limit) {
      const rows = (await (
        await call(token, `/repos/${fullName}/commits?per_page=${limit}`)
      ).json()) as Array<{
        sha: string;
        html_url: string;
        commit: { message: string; author?: { name?: string; date?: string } };
        author?: { login?: string; avatar_url?: string } | null;
      }>;
      return rows.map((c) => ({
        sha: c.sha,
        message: c.commit.message,
        url: c.html_url,
        authorName: c.author?.login ?? c.commit.author?.name ?? null,
        authorAvatarUrl: c.author?.avatar_url ?? null,
        date: c.commit.author?.date ?? new Date().toISOString(),
      }));
    },
    async listPullRequests(token, fullName, limit) {
      const rows = (await (
        await call(
          token,
          `/repos/${fullName}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}`,
        )
      ).json()) as Array<{
        number: number;
        title: string;
        body: string | null;
        html_url: string;
        state: string;
        merged_at: string | null;
        updated_at: string;
        user?: { login?: string; avatar_url?: string } | null;
        head?: { ref?: string };
      }>;
      return rows.map((p) => ({
        number: p.number,
        title: p.title,
        body: p.body,
        url: p.html_url,
        state: p.merged_at ? 'MERGED' : p.state === 'open' ? 'OPEN' : 'CLOSED',
        authorName: p.user?.login ?? null,
        authorAvatarUrl: p.user?.avatar_url ?? null,
        branchName: p.head?.ref ?? null,
        updatedAt: p.updated_at,
      }));
    },
    async getPullRequestDiff(token, fullName, pullNumber) {
      const path = `/repos/${fullName}/pulls/${pullNumber}`;
      const [meta, diffResponse] = await Promise.all([
        call(token, path).then(
          (response) =>
            response.json() as Promise<{
              number: number;
              title: string;
              html_url: string;
              state: string;
              merged_at: string | null;
            }>,
        ),
        fetchImpl(`${GITHUB_API}${path}`, {
          headers: {
            Accept: 'application/vnd.github.diff',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'nexora-backend',
          },
          signal: AbortSignal.timeout(15_000),
        }).catch(() => {
          throw new AppError(504, 'GITHUB_UNAVAILABLE', 'Unable to reach GitHub API');
        }),
      ]);
      if (!diffResponse.ok) throw mapGitHubFailure(diffResponse.status);
      const reader = diffResponse.body?.getReader();
      const decoder = new TextDecoder();
      let remaining = 512 * 1024;
      let diff = '';
      if (reader) {
        try {
          while (remaining > 0) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value.subarray(0, remaining);
            remaining -= chunk.byteLength;
            diff += decoder.decode(chunk, { stream: true });
          }
          if (remaining === 0) await reader.cancel().catch(() => undefined);
          diff += decoder.decode();
        } catch {
          throw new AppError(504, 'GITHUB_UNAVAILABLE', 'Unable to read GitHub pull request diff');
        } finally {
          reader.releaseLock();
        }
      }
      return {
        number: meta.number,
        title: meta.title,
        state: meta.merged_at ? 'MERGED' : meta.state === 'open' ? 'OPEN' : 'CLOSED',
        url: meta.html_url,
        diff,
      };
    },
    async createWebhook(token, fullName, url, secret) {
      const r = (await (
        await call(token, `/repos/${fullName}/hooks`, {
          method: 'POST',
          body: JSON.stringify({
            name: 'web',
            active: true,
            events: ['push', 'pull_request'],
            config: { url, content_type: 'json', secret, insecure_ssl: '0' },
          }),
        })
      ).json()) as { id: number };
      return { id: r.id };
    },
    async deleteWebhook(token, fullName, hookId) {
      await call(token, `/repos/${fullName}/hooks/${hookId}`, { method: 'DELETE' });
    },
    async getTree(token, fullName, branch, path) {
      const clean = path.replace(/^\/+|\/+$/g, '');
      const rows = (await (
        await call(
          token,
          `/repos/${fullName}/contents/${encodePath(clean)}?ref=${encodeURIComponent(branch)}`,
        )
      ).json()) as Array<{ path: string; type: string }> | { path: string; type: string };
      const list = Array.isArray(rows) ? rows : [rows];
      const capped = list.slice(0, 200);
      return {
        entries: capped.map((e) => ({ path: e.path, type: e.type === 'dir' ? 'dir' : 'file' })),
        truncated: list.length > capped.length,
      };
    },
    async getFile(token, fullName, branch, path) {
      const clean = path.replace(/^\/+/, '');
      const r = (await (
        await call(
          token,
          `/repos/${fullName}/contents/${encodePath(clean)}?ref=${encodeURIComponent(branch)}`,
        )
      ).json()) as {
        type?: string;
        size: number;
        content?: string;
        encoding?: string;
        html_url: string;
      };
      if (r.type !== 'file' || !r.content)
        throw new AppError(404, 'GITHUB_NOT_FOUND', 'Not a file');
      if (r.size > 512 * 1024)
        throw new AppError(413, 'GITHUB_FILE_TOO_LARGE', 'File is too large');
      return {
        content: Buffer.from(r.content, 'base64').toString('utf8'),
        size: r.size,
        url: r.html_url,
      };
    },
  };
}

export const githubApi: GitHubApi = createGitHubApi();
