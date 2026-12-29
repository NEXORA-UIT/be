import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { AiActionType, AiProposalStatus } from '@prisma/client';
import type { Request, Response } from 'express';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { createRealtimeMutationMiddleware } from '../../src/infrastructure/realtime/realtime-mutation.middleware.js';
import {
  cleanupExpiredRefreshTokens,
  expireStaleAiProposals,
  pruneRetentionLogs,
} from '../../src/jobs/scheduled-jobs.js';
import { decideProposal } from '../../src/modules/ai/services/ai-proposal.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createCard, moveCard } from '../../src/modules/cards/services/card.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

describe('Issue #19 OCC Decoupling, Scheduled Cleanup Jobs & Realtime Middleware Bypass', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const auditActorIds: string[] = [];

  after(async () => {
    if (auditActorIds.length > 0) {
      await prisma.systemAuditLog.deleteMany({ where: { actorUserId: { in: auditActorIds } } });
    }
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('does NOT bump sibling updatedAt on moveCard / AI MOVE_CARD so sibling AI proposal approves without 409 OCC_CONFLICT', async () => {
    const owner = await prisma.user.create({
      data: { email: `occ-${randomUUID()}@issue19.test`, fullName: 'OCC Owner' },
    });
    userIds.push(owner.id);
    const ws = await createWorkspace(owner.id, { name: 'Issue19 OCC WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(owner.id, ws.id, { name: 'Issue19 OCC Board' });

    const lists = await prisma.list.findMany({
      where: { boardId: board.id },
      orderBy: { position: 'asc' },
    });
    const listA = lists[0]!;
    const listB =
      lists[1] ??
      (await prisma.list.create({ data: { boardId: board.id, name: 'Doing', position: 2048 } }));

    const cardA = await createCard(owner.id, listA.id, { title: 'Card A' });
    const cardB = await createCard(owner.id, listB.id, { title: 'Card B (sibling)' });
    const cardBInitial = await prisma.card.findUniqueOrThrow({ where: { id: cardB.id } });

    // Create a pending AI proposal targeting Card B with OCC snapshot of Card B's updatedAt
    const siblingProposal = await prisma.aiProposal.create({
      data: {
        boardId: board.id,
        requestedBy: owner.id,
        actionType: AiActionType.RESCHEDULE_CARD,
        status: AiProposalStatus.PENDING,
        summary: 'Reschedule Card B',
        payloadJson: {
          cardId: cardB.id,
          dueDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        },
        targetSnapshotsJson: [
          { cardId: cardB.id, updatedAt: cardBInitial.updatedAt.toISOString() },
        ],
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    // 1. UI moveCard: move Card A into listB at position 0 (forces rewritePositions on sibling Card B!)
    await moveCard(owner.id, cardA.id, {
      targetListId: listB.id,
      position: 0,
      updatedAt: new Date(cardA.updatedAt),
    });

    const cardBAfterUiMove = await prisma.card.findUniqueOrThrow({ where: { id: cardB.id } });
    assert.equal(
      cardBAfterUiMove.updatedAt.getTime(),
      cardBInitial.updatedAt.getTime(),
      'Sibling Card B updatedAt must NOT change when Card A is moved into listB',
    );

    // 2. AI MOVE_CARD: move Card A to listA, then back INTO listB (which contains sibling Card B)
    //    AND test precision-collapse batch rebalance + concurrent MOVE_CARDs into listB!
    const cardC = await createCard(owner.id, listB.id, { title: 'Card C (collision neighbor)' });
    // Force precision collapse between Card B and Card C (identical float position)
    await prisma.$executeRaw`UPDATE "Card" SET "position" = 1024 WHERE "id" = ${cardB.id}::uuid`;
    await prisma.$executeRaw`UPDATE "Card" SET "position" = 1024 WHERE "id" = ${cardC.id}::uuid`;

    const aiMoveIntoB = await prisma.aiProposal.create({
      data: {
        boardId: board.id,
        requestedBy: owner.id,
        actionType: AiActionType.MOVE_CARD,
        status: AiProposalStatus.PENDING,
        summary: 'AI Move Card A into listB between B and C',
        payloadJson: { cardId: cardA.id, targetListId: listB.id, position: 1 },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await decideProposal(owner.id, board.id, aiMoveIntoB.id, { decision: 'APPROVE' });

    const cardBAfterAiMove = await prisma.card.findUniqueOrThrow({ where: { id: cardB.id } });
    assert.equal(
      cardBAfterAiMove.updatedAt.getTime(),
      cardBInitial.updatedAt.getTime(),
      'Sibling Card B updatedAt must NOT change on AI MOVE_CARD batch rebalance',
    );

    // Concurrent MOVE_CARD into same destination list must serialize via List FOR UPDATE without duplicate positions
    const cardD = await createCard(owner.id, listA.id, { title: 'Card D (concurrent 1)' });
    const cardE = await createCard(owner.id, listA.id, { title: 'Card E (concurrent 2)' });
    const [pD, pE] = await Promise.all([
      prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: owner.id,
          actionType: AiActionType.MOVE_CARD,
          status: AiProposalStatus.PENDING,
          summary: 'Concurrent move D',
          payloadJson: { cardId: cardD.id, targetListId: listB.id, position: 0 },
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
      prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: owner.id,
          actionType: AiActionType.MOVE_CARD,
          status: AiProposalStatus.PENDING,
          summary: 'Concurrent move E',
          payloadJson: { cardId: cardE.id, targetListId: listB.id, position: 0 },
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
    ]);
    await Promise.all([
      decideProposal(owner.id, board.id, pD.id, { decision: 'APPROVE' }),
      decideProposal(owner.id, board.id, pE.id, { decision: 'APPROVE' }),
    ]);
    const listBCards = await prisma.card.findMany({
      where: { listId: listB.id, deletedAt: null },
      select: { id: true, position: true },
    });
    const uniquePositions = new Set(listBCards.map((c) => c.position));
    assert.equal(
      uniquePositions.size,
      listBCards.length,
      'Concurrent AI MOVE_CARDs into same list must not produce duplicate positions',
    );

    // 3. Now approve siblingProposal on Card B -> MUST succeed without 409 OCC_CONFLICT
    const approvedSibling = await decideProposal(owner.id, board.id, siblingProposal.id, {
      decision: 'APPROVE',
    });
    assert.equal(approvedSibling.proposal.status, AiProposalStatus.APPROVED);
  });

  it('expires stale AI proposals, cleans expired refresh tokens, and prunes old logs including SystemAuditLog', async () => {
    const user = await prisma.user.create({
      data: { email: `cron-${randomUUID()}@issue19.test`, fullName: 'Cron User' },
    });
    userIds.push(user.id);
    auditActorIds.push(user.id);
    const ws = await createWorkspace(user.id, { name: 'Issue19 Cron WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(user.id, ws.id, { name: 'Issue19 Cron Board' });

    const staleProposal = await prisma.aiProposal.create({
      data: {
        boardId: board.id,
        requestedBy: user.id,
        actionType: AiActionType.CREATE_CARD,
        status: AiProposalStatus.PENDING,
        summary: 'Stale proposal',
        payloadJson: { title: 'Stale' },
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const activeProposal = await prisma.aiProposal.create({
      data: {
        boardId: board.id,
        requestedBy: user.id,
        actionType: AiActionType.CREATE_CARD,
        status: AiProposalStatus.PENDING,
        summary: 'Active non-expired proposal',
        payloadJson: { title: 'Active' },
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });

    const expiredToken = await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: `expired-${randomUUID()}`,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const activeToken = await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: `active-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });
    const recentlyRevokedToken = await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: `recent-revoked-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        revokedAt: new Date(Date.now() - 24 * 60 * 60 * 1000), // revoked 1d ago (< 7d)
      },
    });

    const oldDate = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
    const oldUsage = await prisma.aiUsageLog.create({
      data: {
        workspaceId: ws.id,
        boardId: board.id,
        userId: user.id,
        provider: 'openai',
        model: 'gpt-4o-mini',
        promptTokens: 10,
        completionTokens: 10,
        estimatedCostUsd: 0.0001,
        createdAt: oldDate,
      },
    });
    const realOldIncident = await prisma.securityIncident.create({
      data: {
        userId: user.id,
        workspaceId: ws.id,
        boardId: board.id,
        incidentType: 'OUTPUT_DLP',
        severity: 'HIGH',
        actionTaken: 'REDACTED',
        summary: 'Real non-synthetic incident must not be pruned',
        isSynthetic: false,
        createdAt: oldDate,
      },
    });
    const oldAudit = await prisma.systemAuditLog.create({
      data: {
        actorUserId: user.id,
        action: 'OLD_TEST_ACTION',
        targetType: 'SYSTEM',
        targetId: 'default',
        createdAt: oldDate,
      },
    });
    const panicAudit = await prisma.systemAuditLog.create({
      data: {
        actorUserId: user.id,
        action: 'PANIC_REVOKE_ALL_TOKENS',
        targetType: 'SYSTEM',
        targetId: 'global',
        createdAt: oldDate,
      },
    });
    const recentAudit = await prisma.systemAuditLog.create({
      data: {
        actorUserId: user.id,
        action: 'RECENT_TEST_ACTION',
        targetType: 'SYSTEM',
        targetId: 'default',
        createdAt: new Date(),
      },
    });

    const expiryRes = await expireStaleAiProposals();
    assert.ok(expiryRes.expiredCount >= 1);
    const updatedProposal = await prisma.aiProposal.findUniqueOrThrow({
      where: { id: staleProposal.id },
    });
    assert.equal(updatedProposal.status, AiProposalStatus.EXPIRED);
    assert.equal(
      (await prisma.aiProposal.findUniqueOrThrow({ where: { id: activeProposal.id } })).status,
      AiProposalStatus.PENDING,
    );

    const tokenRes = await cleanupExpiredRefreshTokens();
    assert.ok(tokenRes.deletedCount >= 1);
    assert.equal(await prisma.refreshToken.findUnique({ where: { id: expiredToken.id } }), null);
    assert.ok(await prisma.refreshToken.findUnique({ where: { id: activeToken.id } }));
    assert.ok(await prisma.refreshToken.findUnique({ where: { id: recentlyRevokedToken.id } }));

    const pruneRes = await pruneRetentionLogs(90, 180);
    assert.equal(pruneRes.auditLogRetentionDays, 180);
    assert.ok(pruneRes.aiUsageLogsDeleted >= 1);
    assert.ok(pruneRes.systemAuditLogsDeleted >= 1);
    assert.equal(await prisma.aiUsageLog.findUnique({ where: { id: oldUsage.id } }), null);
    assert.equal(await prisma.systemAuditLog.findUnique({ where: { id: oldAudit.id } }), null);
    assert.ok(
      await prisma.securityIncident.findUnique({ where: { id: realOldIncident.id } }),
      'Real non-synthetic SecurityIncident must be preserved',
    );
    assert.ok(
      await prisma.systemAuditLog.findUnique({ where: { id: panicAudit.id } }),
      'Compliance-critical PANIC_REVOKE_ALL_TOKENS audit log must be preserved',
    );
    assert.ok(await prisma.systemAuditLog.findUnique({ where: { id: recentAudit.id } }));
    await prisma.securityIncident.delete({ where: { id: realOldIncident.id } });
  });

  it('bypasses realtime mutation middleware with 0 resolver/DB queries on /auth/*, /system-admin/*, /github/*, /health, and /boards/:id/ai/*', () => {
    let resolverCalls = 0;
    const middleware = createRealtimeMutationMiddleware({
      resolveBoardId: async () => {
        resolverCalls += 1;
        return undefined;
      },
      resolveWorkspaceId: async () => {
        resolverCalls += 1;
        return undefined;
      },
      resolveBoardPmUsers: async () => {
        resolverCalls += 1;
        return [];
      },
      emitBoardChange: async () => {},
      emitWorkspaceChange: async () => {},
      emitUserChange: () => {},
      disconnectBoard: async () => {},
      disconnectWorkspace: async () => {},
      disconnectUser: async () => {},
    });

    const skippedPaths = [
      '/auth/login',
      '/auth/refresh',
      '/system-admin/ai/kill-switch',
      '/system-admin/security/panic-revoke',
      '/github/webhooks',
      '/health',
      '/boards/11111111-1111-4111-8111-111111111111/ai/chat',
    ];

    let nextCalls = 0;
    for (const path of skippedPaths) {
      const req = { method: 'POST', path } as unknown as Request;
      const res = { once() {} } as unknown as Response;
      middleware(req, res, () => {
        nextCalls += 1;
      });
    }

    assert.equal(nextCalls, skippedPaths.length);
    assert.equal(resolverCalls, 0, 'Expected 0 DB resolver calls for bypassed paths');
  });
});
