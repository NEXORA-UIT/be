import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { AiActionType, GitActivityType, OAuthProvider } from '@prisma/client';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

describe('WS-0 Schema & Contract Verification', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  after(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  async function createActor(name: string) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@ws0-fix.test`, fullName: name },
    });
    userIds.push(user.id);
    return { user };
  }

  it('persists all 7 AiActionType values, editedPayload, BoardMembership, and OAuthAccount contract fields', async () => {
    const actor = await createActor('schema-contract');
    const ws = await createWorkspace(actor.user.id, { name: 'Schema Contract WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(actor.user.id, ws.id, { name: 'Schema Contract Board' });

    const membership = await prisma.boardMembership.update({
      where: { boardId_userId: { boardId: board.id, userId: actor.user.id } },
      data: {
        specialty: 'Backend',
        skills: ['TypeScript', 'PostgreSQL'],
        maxActiveCards: 7,
        githubUsername: 'jack1e2401',
      },
    });
    assert.equal(membership.specialty, 'Backend');
    assert.deepEqual(membership.skills, ['TypeScript', 'PostgreSQL']);
    assert.equal(membership.maxActiveCards, 7);
    assert.equal(membership.githubUsername, 'jack1e2401');

    const oauth = await prisma.oAuthAccount.create({
      data: {
        userId: actor.user.id,
        provider: OAuthProvider.GITHUB,
        providerAccountId: `gh-${randomUUID()}`,
        providerUsername: 'jack1e2401',
        accessTokenEncrypted: 'v1:default:iv:tag:cipher',
        scopes: 'repo admin:repo_hook',
      },
    });
    assert.equal(oauth.accessTokenEncrypted, 'v1:default:iv:tag:cipher');
    assert.equal(oauth.scopes, 'repo admin:repo_hook');

    const allActions: AiActionType[] = [
      AiActionType.CREATE_CARD,
      AiActionType.CREATE_CARDS_BATCH,
      AiActionType.BREAKDOWN_CARD_TASKS,
      AiActionType.RESCHEDULE_CARD,
      AiActionType.REASSIGN_CARD,
      AiActionType.MOVE_CARD,
      AiActionType.LINK_DEPENDENCIES,
    ];

    for (const actionType of allActions) {
      const proposal = await prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: actor.user.id,
          actionType,
          summary: `Test ${actionType}`,
          payloadJson: { actionType },
          editedPayload: { adjusted: true },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      assert.equal(proposal.actionType, actionType);
      assert.deepEqual(proposal.editedPayload, { adjusted: true });
    }

    const list = await prisma.list.create({
      data: { boardId: board.id, name: 'Todo', position: 0 },
    });
    const card = await prisma.card.create({
      data: { boardId: board.id, listId: list.id, cardKey: 'NEX-1', title: 'Linked Card' },
    });
    const connection = await prisma.gitHubConnection.create({
      data: {
        boardId: board.id,
        connectedBy: actor.user.id,
        repoOwner: 'NEXORA-UIT',
        repoName: 'be',
        repoFullName: `NEXORA-UIT/be-${randomUUID()}`,
      },
    });

    const boardOnlyActivity = await prisma.cardGitActivity.create({
      data: {
        connectionId: connection.id,
        cardId: null,
        activityType: GitActivityType.COMMIT,
        externalId: `sha-board-${randomUUID()}`,
        title: 'chore: release prep',
        url: 'https://github.com/NEXORA-UIT/be/commit/123',
        occurredAt: new Date(),
      },
    });
    const cardLinkedActivity = await prisma.cardGitActivity.create({
      data: {
        connectionId: connection.id,
        cardId: card.id,
        activityType: GitActivityType.PULL_REQUEST,
        externalId: `pr-${randomUUID()}`,
        title: 'NEX-1: implement feature',
        url: 'https://github.com/NEXORA-UIT/be/pull/1',
        occurredAt: new Date(),
      },
    });

    assert.equal(boardOnlyActivity.cardId, null);
    assert.equal(cardLinkedActivity.cardId, card.id);

    const boardActivities = await prisma.cardGitActivity.findMany({
      where: { connection: { boardId: board.id } },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(boardActivities.length, 2);
  });
});
