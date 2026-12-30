import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  AiActionType,
  AiProposalStatus,
  BoardRole,
  CardPriority,
  GitActivityType,
  ListStatusGroup,
  OAuthProvider,
  UserStatus,
  WorkspaceRole,
} from '@prisma/client';
import { app as mainApp } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import type { GitHubApi } from '../../src/infrastructure/github/github-api.client.js';
import { attachmentStorage } from '../../src/infrastructure/storage/attachment-storage.js';
import { decideProposal } from '../../src/modules/ai/services/ai-proposal.service.js';
import { oauthAccountRepository } from '../../src/modules/auth/repository/oauth-account.repository.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { authErrors } from '../../src/modules/auth/utils/auth.errors.js';
import {
  handleWebhook,
  internalActivity,
  internalPullDiff,
  webhookDisplayUrl,
} from '../../src/modules/github/services/github.service.js';
import { decryptSecret, encryptSecret } from '../../src/shared/utils/crypto.util.js';

const INTERNAL_KEY = 'test-internal-wave2-key-123456';

describe('Issue #30: GitHub OAuth & Webhook Hygiene', () => {
  let server: Server;
  let baseUrl: string;
  let prevInternalKey: string | undefined;

  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];
  const createdStorageKeys: string[] = [];

  let pmUser: { id: string; email: string; token: string };
  let memberUser: { id: string; email: string; token: string };
  let oauthOnlyUser: { id: string; email: string; token: string };
  let boardAId: string;
  let boardBId: string;
  let listATodoId: string;
  let listAInProgressId: string;
  let listADoneId: string;
  let cardA1Id: string;
  let cardA2Id: string;
  let cardB1Id: string;
  let labelAId: string;
  let taskA1Id: string;
  let attachmentAId: string;
  let largeAttachmentAId: string;
  let connectionAId: string;
  const webhookSecret = 'whsec_test_wave2_secret_value';

  async function createUser(prefix: string, withPassword = true) {
    const email = `${prefix}-${randomUUID()}@example.com`;
    const user = await prisma.user.create({
      data: {
        email,
        fullName: `${prefix} User`,
        status: UserStatus.ACTIVE,
        ...(withPassword ? { passwordHash: '$2b$04$abcdefghijklmnopqrstuv' } : {}),
      },
    });
    createdUserIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { id: user.id, email: user.email, token: tokens.accessToken };
  }

  before(async () => {
    prevInternalKey = process.env.INTERNAL_SERVICE_KEY;
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;

    server = mainApp.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to start test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    pmUser = await createUser('w2-pm');
    memberUser = await createUser('w2-member');
    oauthOnlyUser = await createUser('w2-oauth-only', false);

    const ws = await prisma.workspace.create({
      data: {
        name: `Wave2 WS ${randomUUID().slice(0, 6)}`,
        memberships: {
          create: [
            { userId: pmUser.id, role: WorkspaceRole.OWNER },
            { userId: memberUser.id, role: WorkspaceRole.MEMBER },
          ],
        },
      },
    });
    createdWorkspaceIds.push(ws.id);

    const boardA = await prisma.board.create({
      data: {
        workspaceId: ws.id,
        name: 'Board A',
        playbookTemplate: 'SCRUM',
        playbookMarkdown: '# Playbook A\nKeep PRs small.',
        cardCounter: 2,
        memberships: {
          create: [
            {
              userId: pmUser.id,
              role: BoardRole.PM,
              functionalRole: 'Tech Lead',
              githubUsername: 'pm-octocat',
            },
            {
              userId: memberUser.id,
              role: BoardRole.MEMBER,
              functionalRole: 'Backend Dev',
            },
          ],
        },
      },
    });
    boardAId = boardA.id;

    const boardB = await prisma.board.create({
      data: {
        workspaceId: ws.id,
        name: 'Board B',
        cardCounter: 1,
        memberships: {
          create: [{ userId: pmUser.id, role: BoardRole.PM }],
        },
      },
    });
    boardBId = boardB.id;

    const [listTodo, listIp, listDone, listB] = await Promise.all([
      prisma.list.create({
        data: { boardId: boardAId, name: 'Todo', statusGroup: ListStatusGroup.TODO, position: 1 },
      }),
      prisma.list.create({
        data: {
          boardId: boardAId,
          name: 'In Progress',
          statusGroup: ListStatusGroup.IN_PROGRESS,
          position: 2,
        },
      }),
      prisma.list.create({
        data: { boardId: boardAId, name: 'Done', statusGroup: ListStatusGroup.DONE, position: 3 },
      }),
      prisma.list.create({
        data: { boardId: boardBId, name: 'Todo B', statusGroup: ListStatusGroup.TODO, position: 1 },
      }),
    ]);
    listATodoId = listTodo.id;
    listAInProgressId = listIp.id;
    listADoneId = listDone.id;

    labelAId = (
      await prisma.label.create({
        data: { boardId: boardAId, name: 'Backend', color: '#2563eb' },
      })
    ).id;

    const cardA1 = await prisma.card.create({
      data: {
        boardId: boardAId,
        listId: listATodoId,
        cardKey: 'CARD-001',
        title: 'Implement Wave 2 APIs',
        description: 'Details for Wave 2',
        priority: CardPriority.HIGH,
        dueDate: new Date('2027-01-15T12:00:00.000Z'),
        position: 1024,
        assignments: { create: [{ userId: memberUser.id }] },
        labelLinks: { create: [{ labelId: labelAId }] },
      },
    });
    cardA1Id = cardA1.id;

    const cardA2 = await prisma.card.create({
      data: {
        boardId: boardAId,
        listId: listADoneId,
        cardKey: 'CARD-002',
        title: 'Dependency Card',
        priority: CardPriority.LOW,
        dueDate: new Date('2027-03-01T12:00:00.000Z'),
        position: 1024,
      },
    });
    cardA2Id = cardA2.id;

    await prisma.cardDependency.create({
      data: { cardId: cardA1Id, dependsOnCardId: cardA2Id },
    });

    cardB1Id = (
      await prisma.card.create({
        data: {
          boardId: boardBId,
          listId: listB.id,
          cardKey: 'CARD-001',
          title: 'Other board card',
          position: 1024,
        },
      })
    ).id;

    taskA1Id = (
      await prisma.task.create({
        data: { cardId: cardA1Id, title: 'Write unit tests', isCompleted: false, position: 1024 },
      })
    ).id;

    await prisma.comment.createMany({
      data: [
        { cardId: cardA1Id, userId: pmUser.id, content: 'Active comment' },
        {
          cardId: cardA1Id,
          userId: pmUser.id,
          content: 'Deleted comment',
          deletedAt: new Date(),
        },
      ],
    });

    await prisma.activityLog.create({
      data: {
        boardId: boardAId,
        cardId: cardA1Id,
        actorId: pmUser.id,
        action: 'CARD_CREATED',
        details: { note: 'initial' },
      },
    });

    const storageKey = randomUUID();
    createdStorageKeys.push(storageKey);
    await attachmentStorage.put(Buffer.from('hello wave 2 attachment'), {
      storageKey,
      contentType: 'text/plain',
      fileName: 'spec.txt',
    });
    attachmentAId = (
      await prisma.attachment.create({
        data: {
          cardId: cardA1Id,
          userId: pmUser.id,
          fileName: 'spec.txt',
          fileUrl: `/api/v1/attachments/${storageKey}`,
          fileSize: 23,
          mimeType: 'text/plain',
          storageKey,
        },
      })
    ).id;

    largeAttachmentAId = (
      await prisma.attachment.create({
        data: {
          cardId: cardA1Id,
          userId: pmUser.id,
          fileName: 'huge.bin',
          fileUrl: '/api/v1/attachments/huge',
          fileSize: 16 * 1024 * 1024,
          mimeType: 'application/octet-stream',
          storageKey: randomUUID(),
        },
      })
    ).id;

    const conn = await prisma.gitHubConnection.create({
      data: {
        boardId: boardAId,
        connectedBy: pmUser.id,
        repoOwner: 'nexora',
        repoName: 'backend',
        repoFullName: 'nexora/backend',
        defaultBranch: 'main',
        webhookSecret: encryptSecret(webhookSecret),
        accessTokenEncrypted: encryptSecret('ghp_fake_connection_token_for_test'),
        webhookStatus: 'ACTIVE',
      },
    });
    connectionAId = conn.id;

    await prisma.cardGitActivity.create({
      data: {
        connectionId: connectionAId,
        cardId: cardA1Id,
        activityType: GitActivityType.PULL_REQUEST,
        externalId: `42#${cardA1Id}`,
        title: 'PR for CARD-001',
        url: 'https://github.com/nexora/backend/pull/42',
        authorName: 'pm-octocat',
        branchName: 'feat/card-001',
        prState: 'OPEN',
        occurredAt: new Date(),
      },
    });

    await prisma.quickNote.createMany({
      data: [
        { userId: memberUser.id, content: 'Note 1' },
        { userId: memberUser.id, content: 'Note 2' },
        { userId: memberUser.id, content: 'Note 3' },
      ],
    });
  });

  after(async () => {
    if (prevInternalKey === undefined) delete process.env.INTERNAL_SERVICE_KEY;
    else process.env.INTERNAL_SERVICE_KEY = prevInternalKey;

    for (const key of createdStorageKeys) {
      await attachmentStorage.delete(key).catch(() => undefined);
    }
    await prisma.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('#30 BE-W2.3 GitHub OAuth & webhook hygiene', () => {
    it('preserves connect_repo token/scopes on login and blocks silent providerAccountId swap', async () => {
      const elevatedToken = encryptSecret('gho_elevated_repo_token');
      const loginToken = encryptSecret('gho_low_scope_login_token');
      const providerAccountId = `gh-${randomUUID().slice(0, 8)}`;

      await oauthAccountRepository.linkGitHubRepoAccount(
        memberUser.id,
        {
          providerAccountId,
          username: 'member-dev',
          email: memberUser.email,
          fullName: 'Member User',
          avatarUrl: null,
        },
        elevatedToken,
        'repo admin:repo_hook',
      );

      // Re-login with low scopes MUST keep elevated token & scopes
      await oauthAccountRepository.resolveGitHubLogin(
        {
          providerAccountId,
          username: 'member-dev',
          email: memberUser.email,
          fullName: 'Member User',
          avatarUrl: null,
        },
        loginToken,
        'read:user user:email',
      );
      const acct = await prisma.oAuthAccount.findUniqueOrThrow({
        where: { userId_provider: { userId: memberUser.id, provider: OAuthProvider.GITHUB } },
      });
      assert.equal(acct.scopes, 'repo admin:repo_hook');
      assert.equal(decryptSecret(acct.accessTokenEncrypted!), 'gho_elevated_repo_token');

      // Low-scope link_account after connect_repo MUST preserve elevated repo token & scopes
      const linkAccountToken = encryptSecret('gho_low_scope_link_token');
      await oauthAccountRepository.linkGitHubRepoAccount(
        memberUser.id,
        {
          providerAccountId,
          username: 'member-dev',
          email: memberUser.email,
          fullName: 'Member Dev',
          avatarUrl: null,
        },
        linkAccountToken,
        'read:user user:email',
      );
      const acctAfterLink = await prisma.oAuthAccount.findUniqueOrThrow({
        where: { userId_provider: { userId: memberUser.id, provider: OAuthProvider.GITHUB } },
      });
      assert.equal(acctAfterLink.scopes, 'repo admin:repo_hook');
      assert.equal(decryptSecret(acctAfterLink.accessTokenEncrypted!), 'gho_elevated_repo_token');

      await assert.rejects(
        oauthAccountRepository.linkGitHubRepoAccount(
          memberUser.id,
          { providerAccountId: randomUUID(), username: 'other', email: memberUser.email, fullName: 'Other', avatarUrl: null },
          linkAccountToken,
          'read:user',
        ),
        { status: 409, code: 'OAUTH_ACCOUNT_CONFLICT' },
      );
      assert.deepEqual(await prisma.oAuthAccount.findUniqueOrThrow({ where: { id: acctAfterLink.id } }), acctAfterLink);

      // Different providerAccountId for same email -> 409 OAUTH_ACCOUNT_CONFLICT
      await assert.rejects(
        () =>
          oauthAccountRepository.resolveGitHubLogin(
            {
              providerAccountId: `gh-other-${randomUUID().slice(0, 8)}`,
              username: 'attacker',
              email: memberUser.email,
              fullName: 'Attacker',
              avatarUrl: null,
            },
            loginToken,
            'read:user user:email',
          ),
        (err: any) => err.status === 409 && err.code === 'OAUTH_ACCOUNT_CONFLICT',
      );
    });

    it('exposes oauthAccounts on /auth/me (no token) and enforces unlink guard', async () => {
      const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { authorization: `Bearer ${memberUser.token}` },
      });
      assert.equal(meRes.status, 200);
      const meBody = (await meRes.json()) as { data: Record<string, any> };
      assert.equal(meBody.data.oauthAccounts.github.connected, true);
      assert.equal(meBody.data.oauthAccounts.github.hasRepoScope, true);
      assert.equal(meBody.data.oauthAccounts.github.accessTokenEncrypted, undefined);

      // MEMBER with password CAN unlink GitHub
      const unlinkRes = await fetch(`${baseUrl}/api/v1/auth/oauth/github`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${memberUser.token}` },
      });
      assert.equal(unlinkRes.status, 200);

      // OAuth-only user (no password, no Google) CANNOT unlink last auth method
      await prisma.oAuthAccount.create({
        data: {
          userId: oauthOnlyUser.id,
          provider: OAuthProvider.GITHUB,
          providerAccountId: `gh-only-${randomUUID().slice(0, 8)}`,
          providerUsername: 'only-gh',
          scopes: 'read:user user:email',
        },
      });
      const blockedRes = await fetch(`${baseUrl}/api/v1/auth/oauth/github`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${oauthOnlyUser.token}` },
      });
      assert.equal(blockedRes.status, 400);
      const blockedBody = (await blockedRes.json()) as { error: { code: string } };
      assert.equal(blockedBody.error.code, 'CANNOT_UNLINK_LAST_AUTH_METHOD');

      // Error message uses provider name
      assert.match(authErrors.oauthEmailNotVerified('GitHub').message, /GitHub/);
    });

    it('webhook moves card, bumps updatedAt, writes ActivityLog, uses deterministic externalId, and returns full URL', async () => {
      assert.equal(
        webhookDisplayUrl({ API_PUBLIC_URL: 'https://api.nexora.test/' }),
        'https://api.nexora.test/api/v1/github/webhooks',
      );
      assert.equal(webhookDisplayUrl({}), null);
      assert.equal(
        webhookDisplayUrl({ API_PUBLIC_URL: 'https://api.nexora.test/api/v1' }),
        'https://api.nexora.test/api/v1/github/webhooks',
      );

      // Reset cardA1 to TODO for webhook move test
      const beforeMove = await prisma.card.update({
        where: { id: cardA1Id },
        data: { listId: listATodoId, archivedAt: null },
      });
      const rawBody = Buffer.from(
        JSON.stringify({
          action: 'opened',
          repository: { full_name: 'nexora/backend' },
          pull_request: {
            number: 99,
            title: 'CARD-001 webhook move',
            html_url: 'https://github.com/nexora/backend/pull/99',
            state: 'open',
            merged: false,
            updated_at: new Date().toISOString(),
            user: { login: 'pm-octocat' },
            head: { ref: 'feat/card-001-wh' },
          },
        }),
      );
      const signature = `sha256=${createHmac('sha256', webhookSecret).update(rawBody).digest('hex')}`;
      const result = await handleWebhook({ rawBody, event: 'pull_request', signature });
      assert.equal(result.processed, 1);
      assert.equal(result.moved, 1);

      const afterMove = await prisma.card.findUniqueOrThrow({ where: { id: cardA1Id } });
      assert.equal(afterMove.listId, listAInProgressId);
      assert.ok(afterMove.updatedAt.getTime() > beforeMove.updatedAt.getTime());

      const moveLog = await prisma.activityLog.findFirst({
        where: { boardId: boardAId, cardId: cardA1Id, action: 'CARD_MOVED' },
      });
      assert.ok(moveLog);

      const activity = await prisma.cardGitActivity.findUnique({
        where: {
          connectionId_activityType_externalId: {
            connectionId: connectionAId,
            activityType: GitActivityType.PULL_REQUEST,
            externalId: `99#${cardA1Id}`,
          },
        },
      });
      assert.ok(activity);
    });
  });
});

