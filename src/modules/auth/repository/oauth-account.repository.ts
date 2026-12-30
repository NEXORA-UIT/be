import { OAuthProvider, Prisma } from '@prisma/client';

import { prisma } from '../../../infrastructure/database/prisma.js';
import { authErrors } from '../utils/auth.errors.js';

export type GoogleAccountProfile = {
  providerAccountId: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
};

export type GitHubAccountProfile = {
  providerAccountId: string;
  username: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
};

const accountWithUser = { user: true } as const;

export function parseOAuthScopes(scopes: string | null | undefined): string[] {
  if (!scopes) return [];
  return scopes
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function hasGitHubRepoScope(scopes: string | null | undefined): boolean {
  const parsed = new Set(parseOAuthScopes(scopes));
  return parsed.has('repo') || parsed.has('admin:repo_hook');
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function findGoogleAccount(providerAccountId: string) {
  return prisma.oAuthAccount.findUnique({
    where: {
      provider_providerAccountId: {
        provider: OAuthProvider.GOOGLE,
        providerAccountId,
      },
    },
    include: accountWithUser,
  });
}

async function createOrLinkGoogleAccount(profile: GoogleAccountProfile) {
  return prisma.$transaction(async (transaction) => {
    const account = await transaction.oAuthAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider: OAuthProvider.GOOGLE,
          providerAccountId: profile.providerAccountId,
        },
      },
      include: accountWithUser,
    });
    if (account) return account.user;

    const existingUser = await transaction.user.findUnique({
      where: { email: profile.email },
    });
    if (existingUser) {
      await transaction.oAuthAccount.create({
        data: {
          userId: existingUser.id,
          provider: OAuthProvider.GOOGLE,
          providerAccountId: profile.providerAccountId,
          providerEmail: profile.email,
        },
      });
      return existingUser;
    }

    return transaction.user.create({
      data: {
        email: profile.email,
        fullName: profile.fullName,
        avatarUrl: profile.avatarUrl,
        oauthAccounts: {
          create: {
            provider: OAuthProvider.GOOGLE,
            providerAccountId: profile.providerAccountId,
            providerEmail: profile.email,
          },
        },
      },
    });
  });
}

export const oauthAccountRepository = {
  findGoogleAccount,

  async resolveGoogleAccount(profile: GoogleAccountProfile) {
    const account = await findGoogleAccount(profile.providerAccountId);
    if (account) return account.user;

    try {
      return await createOrLinkGoogleAccount(profile);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;

      const concurrentAccount = await findGoogleAccount(profile.providerAccountId);
      if (concurrentAccount) return concurrentAccount.user;

      throw authErrors.oauthAccountConflict();
    }
  },

  async resolveGitHubLogin(
    profile: GitHubAccountProfile,
    accessTokenEncrypted: string,
    scopes: string,
  ) {
    const existing = await prisma.oAuthAccount.findUnique({
      where: {
        provider_providerAccountId: {
          provider: OAuthProvider.GITHUB,
          providerAccountId: profile.providerAccountId,
        },
      },
      include: accountWithUser,
    });
    if (existing) {
      const preserveElevatedToken = Boolean(existing.accessTokenEncrypted) && hasGitHubRepoScope(existing.scopes) && !hasGitHubRepoScope(scopes);
      await prisma.oAuthAccount.update({
        where: { id: existing.id },
        data: {
          providerEmail: profile.email,
          providerUsername: profile.username,
          ...(preserveElevatedToken ? {} : { accessTokenEncrypted, scopes }),
        },
      });
      return existing.user;
    }

    try {
      return await prisma.$transaction(async (tx) => {
        const userByEmail = await tx.user.findUnique({ where: { email: profile.email } });
        if (userByEmail) {
          const existingForUser = await tx.oAuthAccount.findUnique({
            where: { userId_provider: { userId: userByEmail.id, provider: OAuthProvider.GITHUB } },
          });
          if (existingForUser && existingForUser.providerAccountId !== profile.providerAccountId) {
            throw authErrors.oauthAccountConflict();
          }
          if (existingForUser) {
            const preserveElevatedToken = Boolean(existingForUser.accessTokenEncrypted) && hasGitHubRepoScope(existingForUser.scopes) && !hasGitHubRepoScope(scopes);
            await tx.oAuthAccount.update({
              where: { id: existingForUser.id },
              data: {
                providerEmail: profile.email,
                providerUsername: profile.username,
                ...(preserveElevatedToken ? {} : { accessTokenEncrypted, scopes }),
              },
            });
          } else {
            await tx.oAuthAccount.create({
              data: {
                userId: userByEmail.id,
                provider: OAuthProvider.GITHUB,
                providerAccountId: profile.providerAccountId,
                providerEmail: profile.email,
                providerUsername: profile.username,
                accessTokenEncrypted,
                scopes,
              },
            });
          }
          return userByEmail;
        }

        return tx.user.create({
          data: {
            email: profile.email,
            fullName: profile.fullName,
            avatarUrl: profile.avatarUrl,
            oauthAccounts: {
              create: {
                provider: OAuthProvider.GITHUB,
                providerAccountId: profile.providerAccountId,
                providerEmail: profile.email,
                providerUsername: profile.username,
                accessTokenEncrypted,
                scopes,
              },
            },
          },
        });
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const concurrent = await prisma.oAuthAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: OAuthProvider.GITHUB,
            providerAccountId: profile.providerAccountId,
          },
        },
        include: accountWithUser,
      });
      if (concurrent) return concurrent.user;
      throw authErrors.oauthAccountConflict();
    }
  },

  async linkGitHubRepoAccount(
    userId: string,
    profile: GitHubAccountProfile,
    accessTokenEncrypted: string,
    scopes: string,
  ) {
    return prisma.$transaction(async (tx) => {
      const owner = await tx.oAuthAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: OAuthProvider.GITHUB,
            providerAccountId: profile.providerAccountId,
          },
        },
      });
      if (owner && owner.userId !== userId) {
        throw authErrors.oauthAccountConflict();
      }

      const existing = await tx.oAuthAccount.findUnique({
        where: { userId_provider: { userId, provider: OAuthProvider.GITHUB } },
      });
      if (existing && existing.providerAccountId !== profile.providerAccountId) {
        throw authErrors.oauthAccountConflict();
      }
      const preserveElevatedToken = Boolean(
        existing &&
        existing.accessTokenEncrypted &&
        hasGitHubRepoScope(existing.scopes) &&
        !hasGitHubRepoScope(scopes),
      );

      if (existing) {
        return tx.oAuthAccount.update({
          where: { id: existing.id },
          data: {
            providerEmail: profile.email || null,
            providerUsername: profile.username,
            ...(preserveElevatedToken ? {} : { accessTokenEncrypted, scopes }),
          },
        });
      }
      return tx.oAuthAccount.create({
        data: {
          userId,
          provider: OAuthProvider.GITHUB,
          providerAccountId: profile.providerAccountId,
          providerEmail: profile.email || null,
          providerUsername: profile.username,
          accessTokenEncrypted,
          scopes,
        },
      });
    });
  },
  async getOAuthAccountsSummary(userId: string) {
    const accounts = await prisma.oAuthAccount.findMany({
      where: { userId },
      select: {
        provider: true,
        providerEmail: true,
        providerUsername: true,
        accessTokenEncrypted: true,
        scopes: true,
      },
    });
    const google = accounts.find((a) => a.provider === OAuthProvider.GOOGLE);
    const github = accounts.find((a) => a.provider === OAuthProvider.GITHUB);
    const githubScopes = parseOAuthScopes(github?.scopes);
    return {
      google: {
        connected: Boolean(google),
        email: google?.providerEmail ?? null,
      },
      github: {
        connected: Boolean(github),
        username: github?.providerUsername ?? null,
        scopes: githubScopes,
        hasRepoScope: Boolean(github?.accessTokenEncrypted) && hasGitHubRepoScope(github?.scopes),
      },
    };
  },

  async unlinkGitHubAccount(userId: string) {
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          passwordHash: true,
          oauthAccounts: { select: { id: true, provider: true } },
        },
      });
      if (!user) throw authErrors.invalidAccessToken();
      const githubAccount = user.oauthAccounts.find((a) => a.provider === OAuthProvider.GITHUB);
      if (!githubAccount) throw authErrors.oauthAccountNotLinked('GitHub');

      const hasPassword = Boolean(user.passwordHash);
      const otherProviders = user.oauthAccounts.filter((a) => a.provider !== OAuthProvider.GITHUB);
      if (!hasPassword && otherProviders.length === 0) {
        throw authErrors.cannotUnlinkLastAuthMethod();
      }

      await tx.gitHubConnection.updateMany({
        where: { connectedBy: userId, accessTokenEncrypted: null },
        data: { webhookStatus: 'REVOKED' },
      });
      await tx.oAuthAccount.delete({ where: { id: githubAccount.id } });
      return { unlinked: true, provider: 'GITHUB' as const };
    });
  },
};
