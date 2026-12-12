const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_USER_EMAILS_URL = 'https://api.github.com/user/emails';

export type GitHubTokenExchangeResult = {
  accessToken: string;
  scopes: string[];
};

export type GitHubUserProfile = {
  providerAccountId: string;
  username: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  avatarUrl: string | null;
};

type GitHubUserResponse = {
  id: number;
  login: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
};

type GitHubEmailResponse = {
  email: string;
  primary: boolean;
  verified: boolean;
};

export const githubOAuthClient = {
  createAuthorizationUrl(params: {
    clientId: string;
    redirectUri: string;
    state: string;
    scopes: readonly string[];
  }): string {
    const url = new URL(GITHUB_AUTHORIZE_URL);
    url.searchParams.set('client_id', params.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('state', params.state);
    url.searchParams.set('scope', params.scopes.join(' '));
    return url.toString();
  },

  async exchangeCode(params: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
  }): Promise<GitHubTokenExchangeResult> {
    const response = await fetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: params.clientId,
        client_secret: params.clientSecret,
        redirect_uri: params.redirectUri,
        code: params.code,
      }),
    });

    if (!response.ok) {
      throw new Error(`GitHub token exchange failed with status ${response.status}`);
    }

    const payload = (await response.json()) as {
      access_token?: string;
      scope?: string;
      error?: string;
    };

    if (!payload.access_token || payload.error) {
      throw new Error(payload.error ?? 'Missing access_token from GitHub');
    }

    const scopes = (payload.scope ?? '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      accessToken: payload.access_token,
      scopes,
    };
  },

  async fetchUserProfile(accessToken: string): Promise<GitHubUserProfile> {
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'Nexora-Backend',
    };

    const userRes = await fetch(GITHUB_USER_URL, { headers });
    if (!userRes.ok) {
      throw new Error(`GitHub /user failed with status ${userRes.status}`);
    }
    const userData = (await userRes.json()) as GitHubUserResponse;

    let email = userData.email ?? '';
    let emailVerified = false;

    const emailsRes = await fetch(GITHUB_USER_EMAILS_URL, { headers });
    if (emailsRes.ok) {
      const emails = (await emailsRes.json()) as GitHubEmailResponse[];
      const primaryVerified = emails.find((e) => e.primary && e.verified);
      const anyVerified = emails.find((e) => e.verified);
      const selected = primaryVerified ?? anyVerified ?? emails[0];
      if (selected) {
        email = selected.email;
        emailVerified = selected.verified;
      }
    }

    return {
      providerAccountId: String(userData.id),
      username: userData.login,
      email,
      emailVerified,
      fullName: (userData.name?.trim() || userData.login).trim(),
      avatarUrl: userData.avatar_url ?? null,
    };
  },
};
