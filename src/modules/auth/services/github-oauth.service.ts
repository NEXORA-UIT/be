import { UserStatus } from '@prisma/client';

import { oauthConfig } from '../../../config/oauth.config.js';
import { githubOAuthClient } from '../../../infrastructure/oauth/github.client.js';
import { encryptSecret } from '../../../shared/utils/crypto.util.js';
import { oauthAccountRepository } from '../repository/oauth-account.repository.js';
import { oauthStateRepository } from '../repository/oauth-state.repository.js';
import { GITHUB_OAUTH } from '../utils/auth.constants.js';
import { authErrors } from '../utils/auth.errors.js';
import { hashToken, randomToken } from '../utils/token.util.js';
import { issueTokens } from './token.service.js';

type GitHubClient = Pick<
  typeof githubOAuthClient,
  'createAuthorizationUrl' | 'exchangeCode' | 'fetchUserProfile'
>;

function getGitHubConfig() {
  if (
    !oauthConfig.githubClientId ||
    !oauthConfig.githubClientSecret ||
    !oauthConfig.githubRedirectUri
  ) {
    throw authErrors.githubOAuthNotConfigured();
  }

  return {
    clientId: oauthConfig.githubClientId,
    clientSecret: oauthConfig.githubClientSecret,
    redirectUri: oauthConfig.githubRedirectUri,
  };
}

export async function startGitHubOAuth(
  input: {
    mode: 'login' | 'connect_repo' | 'link_account';
    userId?: string;
    boardId?: string;
    returnTo?: string;
  },
  client: GitHubClient = githubOAuthClient,
) {
  if ((input.mode === 'connect_repo' || input.mode === 'link_account') && !input.userId) {
    throw authErrors.missingAccessToken();
  }

  const config = getGitHubConfig();
  const loginToken = randomToken();
  const scopes =
    input.mode === 'connect_repo' ? GITHUB_OAUTH.connectRepoScopes : GITHUB_OAUTH.loginScopes;

  await oauthStateRepository.save(
    hashToken(loginToken),
    {
      provider: GITHUB_OAUTH.provider,
      mode: input.mode,
      userId: input.userId,
      boardId: input.boardId,
      returnTo: input.returnTo,
    },
    oauthConfig.stateTtlSeconds,
  );

  const authorizationUrl = client.createAuthorizationUrl({
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    state: loginToken,
    scopes,
  });

  return {
    authorizationUrl,
    loginToken,
    mode: input.mode,
  };
}

export async function completeGitHubOAuth(
  input: {
    authorizationCode: string;
    loginToken: string;
    currentUserId?: string;
  },
  client: GitHubClient = githubOAuthClient,
) {
  const config = getGitHubConfig();
  const tokenHash = hashToken(input.loginToken);
  const pending = await oauthStateRepository.peek(tokenHash);
  if (!pending || pending.provider !== 'GITHUB') throw authErrors.invalidOAuthState();
  if (pending.mode !== 'login' && (!input.currentUserId || pending.userId !== input.currentUserId)) {
    throw authErrors.missingAccessToken();
  }
  const state = await oauthStateRepository.consume(tokenHash);
  if (!state || state.provider !== GITHUB_OAUTH.provider) {
    throw authErrors.invalidOAuthState();
  }

  if (state.mode === 'connect_repo' || state.mode === 'link_account') {
    if (!input.currentUserId || input.currentUserId !== state.userId) {
      throw authErrors.missingAccessToken();
    }
  }

  let tokenExchange;
  let profile;
  try {
    tokenExchange = await client.exchangeCode({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUri,
      code: input.authorizationCode,
    });
    profile = await client.fetchUserProfile(tokenExchange.accessToken);
  } catch (error) {
    console.error('[GitHub OAuth] Token exchange or profile fetch failed:', error);
    throw authErrors.githubAuthenticationFailed();
  }

  const encryptedToken = encryptSecret(tokenExchange.accessToken);
  const effectiveScopes =
    tokenExchange.scopes.length > 0
      ? tokenExchange.scopes
      : Array.from(
          state.mode === 'connect_repo' ? GITHUB_OAUTH.connectRepoScopes : GITHUB_OAUTH.loginScopes,
        );

  if (state.mode === 'connect_repo' || state.mode === 'link_account') {
    await oauthAccountRepository.linkGitHubRepoAccount(
      state.userId!,
      {
        providerAccountId: profile.providerAccountId,
        username: profile.username,
        email: profile.email.trim().toLowerCase(),
        fullName: profile.fullName,
        avatarUrl: profile.avatarUrl,
      },
      encryptedToken,
      effectiveScopes.join(' '),
    );

    return {
      mode: state.mode,
      connected: true,
      providerUsername: profile.username,
      scopes: effectiveScopes,
      boardId: state.boardId ?? null,
      returnTo: state.returnTo ?? null,
    };
  }

  if (!profile.email || !profile.emailVerified) {
    throw authErrors.oauthEmailNotVerified('GitHub');
  }

  const user = await oauthAccountRepository.resolveGitHubLogin(
    {
      providerAccountId: profile.providerAccountId,
      username: profile.username,
      email: profile.email.trim().toLowerCase(),
      fullName: profile.fullName,
      avatarUrl: profile.avatarUrl,
    },
    encryptedToken,
    effectiveScopes.join(' '),
  );
  if (user.status !== UserStatus.ACTIVE) {
    throw authErrors.accountLocked();
  }

  const tokens = await issueTokens(user.id);
  return {
    mode: 'login' as const,
    ...tokens,
  };
}

export async function unlinkGitHubAccount(userId: string) {
  return oauthAccountRepository.unlinkGitHubAccount(userId);
}
