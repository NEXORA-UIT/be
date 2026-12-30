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

describe('Issue #29: Internal APIs & 4 HITL Write Proposal Handlers', () => {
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
          fileName: 'Tài liệu.txt',
          fileUrl: `/api/v1/attachments/${storageKey}`,
          fileSize: 23,
          mimeType: 'text/plain',
          storageKey,
        },
      })
    ).id;

    const largeKey = randomUUID();
    createdStorageKeys.push(largeKey);
    await attachmentStorage.put(Buffer.alloc(15 * 1024 * 1024 + 1), {
      storageKey: largeKey,
      contentType: 'application/octet-stream',
      fileName: 'huge.bin',
    });
    largeAttachmentAId = (
      await prisma.attachment.create({
        data: {
          cardId: cardA1Id,
          userId: pmUser.id,
          fileName: 'huge.bin',
          fileUrl: '/api/v1/attachments/huge',
          fileSize: 0, // Stale metadata must not bypass the storage read limit.
          mimeType: 'application/octet-stream',
          storageKey: largeKey,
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

  describe('#29 BE-W2.1 internal APIs', () => {
    const internalHeaders = () => ({ 'x-internal-service-key': INTERNAL_KEY });

    it('rejects missing or invalid internal service key with 401', async () => {
      const missing = await fetch(`${baseUrl}/api/v1/internal/boards/${boardAId}/playbook`);
      assert.equal(missing.status, 401);
      const invalid = await fetch(`${baseUrl}/api/v1/internal/boards/${boardAId}/labels`, {
        headers: { 'x-internal-service-key': 'wrong' },
      });
      assert.equal(invalid.status, 401);
    });

    it('returns full card detail scoped to board and blocks cross-board with 404', async () => {
      const ok = await fetch(`${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}`, {
        headers: internalHeaders(),
      });
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as Record<string, any>;
      assert.equal(body.card_key, 'CARD-001');
      assert.equal(body.assignees.length, 1);
      assert.equal(body.assignees[0].email, undefined);
      assert.equal(body.labels.length, 1);
      assert.equal(body.tasks.length, 1);
      assert.equal(body.dependencies.length, 1);
      assert.equal(body.attachments_meta.length, 2);
      assert.equal(body.git_activities.length, 1);

      const crossBoard = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardB1Id}`,
        { headers: internalHeaders() },
      );
      assert.equal(crossBoard.status, 404);
    });

    it('returns non-deleted comments, enforces limit<=50, and returns safe activity logs', async () => {
      const badLimit = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}/comments?limit=51`,
        { headers: internalHeaders() },
      );
      assert.equal(badLimit.status, 400);

      const commentsRes = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}/comments?limit=30&offset=0`,
        { headers: internalHeaders() },
      );
      assert.equal(commentsRes.status, 200);
      const commentsBody = (await commentsRes.json()) as Record<string, any>;
      assert.equal(commentsBody.total_count, 1);
      assert.equal(commentsBody.comments[0].content, 'Active comment');

      const activityRes = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}/activity?limit=30&offset=0`,
        { headers: internalHeaders() },
      );
      assert.equal(activityRes.status, 200);
      const activityBody = (await activityRes.json()) as Record<string, any>;
      assert.ok(activityBody.items.length >= 1);
      assert.equal(activityBody.items[0].action, 'CARD_CREATED');
      assert.equal(activityBody.items[0].email, undefined);
    });

    it('streams attachment content, blocks cross-board, and rejects >15MB', async () => {
      const ok = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}/attachments/${attachmentAId}/content`,
        { headers: internalHeaders() },
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
      assert.ok(
        ok.headers.get('content-disposition')?.includes(encodeURIComponent('Tài liệu.txt')),
      );
      assert.equal(await ok.text(), 'hello wave 2 attachment');

      const tooLarge = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/${cardA1Id}/attachments/${largeAttachmentAId}/content`,
        { headers: internalHeaders() },
      );
      assert.equal(tooLarge.status, 413);

      const crossBoard = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardBId}/cards/${cardA1Id}/attachments/${attachmentAId}/content`,
        { headers: internalHeaders() },
      );
      assert.equal(crossBoard.status, 404);
    });

    it('returns playbook, labels, due_from/due_to search, functional_role, and quick-notes offset', async () => {
      const playbookRes = await fetch(`${baseUrl}/api/v1/internal/boards/${boardAId}/playbook`, {
        headers: internalHeaders(),
      });
      assert.equal(playbookRes.status, 200);
      const playbook = (await playbookRes.json()) as Record<string, any>;
      assert.equal(playbook.playbook_template, 'SCRUM');
      assert.match(playbook.playbook_markdown, /Keep PRs small/);

      const labelsRes = await fetch(`${baseUrl}/api/v1/internal/boards/${boardAId}/labels`, {
        headers: internalHeaders(),
      });
      assert.equal(labelsRes.status, 200);
      const labelsBody = (await labelsRes.json()) as Record<string, any>;
      assert.equal(labelsBody.labels[0].name, 'Backend');

      const searchRes = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/cards/search?due_from=2027-01-01&due_to=2027-01-31`,
        { headers: internalHeaders() },
      );
      assert.equal(searchRes.status, 200);
      const searchBody = (await searchRes.json()) as Record<string, any>;
      assert.equal(searchBody.cards.length, 1);
      assert.equal(searchBody.cards[0].card_key, 'CARD-001');

      const workloadRes = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/members-workload`,
        { headers: internalHeaders() },
      );
      assert.equal(workloadRes.status, 200);
      const workloadBody = (await workloadRes.json()) as Record<string, any>;
      const pmEntry = workloadBody.members.find((m: any) => m.user_id === pmUser.id);
      assert.equal(pmEntry.functional_role, 'Tech Lead');

      const notesRes = await fetch(
        `${baseUrl}/api/v1/internal/boards/${boardAId}/quick-notes?user_id=${memberUser.id}&limit=1&offset=1`,
        { headers: internalHeaders() },
      );
      assert.equal(notesRes.status, 200);
      const notesBody = (await notesRes.json()) as Record<string, any>;
      assert.equal(notesBody.items.length, 1);
      assert.equal(notesBody.total_count, 3);
      assert.equal(notesBody.has_more, true);
    });

    it('includes card_id/card_key in internalActivity and redacts/caps PR diff', async () => {
      const activity = await internalActivity(boardAId, 'nexora/backend', 10);
      assert.equal(activity.items[0]?.card_id, cardA1Id);
      assert.equal(activity.items[0]?.card_key, 'CARD-001');

      const secret = 'ghp_1234567890abcdefghijklmnop';
      const longDiff =
        `diff --git a/a.ts b/a.ts\n+const token = "${secret}";\n` + 'x'.repeat(25_000);
      const fakeApi: Pick<GitHubApi, 'getPullRequestDiff'> = {
        async getPullRequestDiff() {
          return {
            number: 42,
            title: 'Add auth',
            state: 'OPEN',
            url: 'https://github.com/nexora/backend/pull/42',
            diff: longDiff,
          };
        },
      };
      const diffResult = await internalPullDiff(
        boardAId,
        'nexora/backend',
        42,
        fakeApi as GitHubApi,
      );
      assert.equal(diffResult.truncated, true);
      assert.equal(diffResult.diff_text.length, 24_000);
      assert.ok(!diffResult.diff_text.includes(secret));
      assert.ok(diffResult.diff_text.includes('[REDACTED]'));
    });
  });

  describe('#29 BE-W2.2 HITL write proposals', () => {
    it('executes UPDATE_CARD (with OCC), ADD_CARD_COMMENT, CREATE_QUICK_NOTE, and ARCHIVE_CARD', async () => {
      const cardBefore = await prisma.card.findUniqueOrThrow({ where: { id: cardA1Id } });

      // Stale OCC fails with 409
      const staleProposal = await prisma.aiProposal.create({
        data: {
          boardId: boardAId,
          requestedBy: pmUser.id,
          actionType: AiActionType.UPDATE_CARD,
          status: AiProposalStatus.PENDING,
          summary: 'Stale update',
          payloadJson: {
            cardId: cardA1Id,
            title: 'Should fail',
            expectedUpdatedAt: new Date(cardBefore.updatedAt.getTime() - 5000).toISOString(),
          },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await assert.rejects(
        () => decideProposal(pmUser.id, boardAId, staleProposal.id, { decision: 'APPROVE' }),
        (err: any) => err.status === 409 && err.code === 'OCC_CONFLICT',
      );

      // Valid UPDATE_CARD
      const updateProposal = await prisma.aiProposal.create({
        data: {
          boardId: boardAId,
          requestedBy: pmUser.id,
          actionType: AiActionType.UPDATE_CARD,
          status: AiProposalStatus.PENDING,
          summary: 'Update Wave 2 card',
          payloadJson: {
            cardId: cardA1Id,
            title: 'Updated Wave 2 APIs',
            description: 'Updated description',
            priority: 'URGENT',
            labelIds: [labelAId],
            toggleTaskIds: [taskA1Id],
            expectedUpdatedAt: cardBefore.updatedAt.toISOString(),
          },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await decideProposal(pmUser.id, boardAId, updateProposal.id, { decision: 'APPROVE' });
      const updatedTask = await prisma.task.findUniqueOrThrow({ where: { id: taskA1Id } });
      assert.equal(updatedTask.isCompleted, true);

      assert.ok(await prisma.activityLog.findFirst({
        where: { cardId: cardA1Id, action: 'CARD_UPDATED', actorId: pmUser.id },
      }));
      for (const expectedUpdatedAt of [undefined, cardBefore.updatedAt.toISOString()]) {
        const duplicate = await prisma.aiProposal.create({
          data: {
            boardId: boardAId,
            requestedBy: pmUser.id,
            actionType: AiActionType.UPDATE_CARD,
            status: AiProposalStatus.PENDING,
            summary: 'Repeat task toggle',
            payloadJson: { cardId: cardA1Id, toggleTaskIds: [taskA1Id], expectedUpdatedAt },
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        await assert.rejects(
          decideProposal(pmUser.id, boardAId, duplicate.id, { decision: 'APPROVE' }),
          { code: 'OCC_CONFLICT' },
        );
      }
      assert.equal((await prisma.task.findUniqueOrThrow({ where: { id: taskA1Id } })).isCompleted, true);

      // ADD_CARD_COMMENT
      const commentProposal = await prisma.aiProposal.create({
        data: {
          boardId: boardAId,
          requestedBy: pmUser.id,
          actionType: AiActionType.ADD_CARD_COMMENT,
          status: AiProposalStatus.PENDING,
          summary: 'Add AI comment',
          payloadJson: { cardId: cardA1Id, content: 'Approved by PM via HITL' },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const commentOut = await decideProposal(pmUser.id, boardAId, commentProposal.id, {
        decision: 'APPROVE',
      });
      const createdComment = await prisma.comment.findUniqueOrThrow({
        where: { id: (commentOut.result as any).comment.id },
      });
      assert.equal(createdComment.userId, pmUser.id);
      assert.deepEqual(createdComment.metadata, { createdViaAiProposalId: commentProposal.id });

      // CREATE_QUICK_NOTE
      const noteProposal = await prisma.aiProposal.create({
        data: {
          boardId: boardAId,
          requestedBy: memberUser.id,
          actionType: AiActionType.CREATE_QUICK_NOTE,
          status: AiProposalStatus.PENDING,
          summary: 'Save quick note',
          payloadJson: { content: 'Follow up with QA team' },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const noteOut = await decideProposal(pmUser.id, boardAId, noteProposal.id, {
        decision: 'APPROVE',
      });
      assert.equal((noteOut.result as any).quickNote.userId, memberUser.id);

      // ARCHIVE_CARD
      const archiveProposal = await prisma.aiProposal.create({
        data: {
          boardId: boardAId,
          requestedBy: pmUser.id,
          actionType: AiActionType.ARCHIVE_CARD,
          status: AiProposalStatus.PENDING,
          summary: 'Archive dependency card',
          payloadJson: {
            cardId: cardA2Id,
            expectedUpdatedAt: (
              await prisma.card.findUniqueOrThrow({ where: { id: cardA2Id } })
            ).updatedAt.toISOString(),
          },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await decideProposal(pmUser.id, boardAId, archiveProposal.id, { decision: 'APPROVE' });
      const archived = await prisma.card.findUniqueOrThrow({ where: { id: cardA2Id } });
      assert.ok(archived.archivedAt !== null);
    });
  });
});
