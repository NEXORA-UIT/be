import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { app } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import {
  registerRealtimeGateway,
  type BoardChangeEvent,
} from '../../src/infrastructure/realtime/events.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { bulkUpdateCards } from '../../src/modules/cards/services/bulk-card.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

describe('Bulk Card Actions REST flows (PATCH /boards/:boardId/cards/bulk)', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const boardEvents: BoardChangeEvent[] = [];
  const userEvents: Array<{ userId: string; change: string }> = [];
  let server: Server;
  let baseUrl: string;
  let unregisterGateway: () => void;

  before(async () => {
    unregisterGateway = registerRealtimeGateway({
      emitBoardChange: async (event) => {
        boardEvents.push(event);
      },
      emitWorkspaceChange: async () => {},
      emitUserChange: (userId, change) => {
        userEvents.push({ userId, change });
      },
      emitAiProposalUpdated: () => {},
      disconnectSession: async () => {},
      disconnectUser: async () => {},
      disconnectBoard: async () => {},
      disconnectWorkspace: async () => {},
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind a port');
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
  });

  after(async () => {
    unregisterGateway();
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function createActor(name: string) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@bulk.test`, fullName: name },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, accessToken: tokens.accessToken };
  }

  async function call(path: string, method: string, accessToken: string, body?: object) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const contentType = response.headers.get('content-type') ?? '';
    const responseBody = contentType.includes('application/json')
      ? ((await response.json()) as any)
      : await response.text();
    return { status: response.status, body: responseBody };
  }

  async function createFixture() {
    const owner = await createActor('bulk-owner');
    const workspace = await createWorkspace(owner.user.id, {
      name: `Bulk workspace ${randomUUID()}`,
    });
    workspaceIds.push(workspace.id);
    const boardRes = await call(`/workspaces/${workspace.id}/boards`, 'POST', owner.accessToken, {
      name: `Bulk board ${randomUUID()}`,
    });
    assert.equal(boardRes.status, 201);
    const board = boardRes.body.data as { id: string };
    const lists = await prisma.list.findMany({
      where: { boardId: board.id, archivedAt: null },
      orderBy: { position: 'asc' },
    });
    const todo = lists.find((l) => l.statusGroup === 'TODO')!;
    const inProgress = lists.find((l) => l.statusGroup === 'IN_PROGRESS')!;
    const done = lists.find((l) => l.statusGroup === 'DONE')!;
    return { owner, workspace, board, lists, todo, inProgress, done };
  }

  async function createCard(
    token: string,
    listId: string,
    title: string,
    priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT' = 'MEDIUM',
  ) {
    const res = await call(`/lists/${listId}/cards`, 'POST', token, { title, priority });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data as { id: string; updatedAt: string; listId: string; priority: string };
  }

  it('validates schema bounds (0 items, 51 items, duplicate cardIds, missing targetListId)', async () => {
    const { owner, board } = await createFixture();
    const dummyId = randomUUID();
    const now = new Date().toISOString();

    const empty = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      items: [],
    });
    assert.equal(empty.status, 400);

    const tooMany = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      items: Array.from({ length: 51 }, () => ({ cardId: randomUUID(), updatedAt: now })),
    });
    assert.equal(tooMany.status, 400);

    const dupes = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      items: [
        { cardId: dummyId, updatedAt: now },
        { cardId: dummyId, updatedAt: now },
      ],
    });
    assert.equal(dupes.status, 400);

    const missingTarget = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'MOVE',
      items: [{ cardId: dummyId, updatedAt: now }],
    });
    assert.equal(missingTarget.status, 400);
  });

  it('enforces board write authz, archived board, cross-board targetList, and non-member assignee', async () => {
    const fxA = await createFixture();
    const fxB = await createFixture();
    const outsider = await createActor('bulk-outsider');
    const cA = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Card A');

    const forbidden = await call(`/boards/${fxA.board.id}/cards/bulk`, 'PATCH', outsider.accessToken, {
      action: 'PRIORITY',
      priority: 'URGENT',
      items: [{ cardId: cA.id, updatedAt: cA.updatedAt }],
    });
    assert.equal(forbidden.status, 403);

    const foreignList = await call(`/boards/${fxA.board.id}/cards/bulk`, 'PATCH', fxA.owner.accessToken, {
      action: 'MOVE',
      targetListId: fxB.todo.id,
      items: [{ cardId: cA.id, updatedAt: cA.updatedAt }],
    });
    assert.equal(foreignList.status, 404);

    const badAssignee = await call(`/boards/${fxA.board.id}/cards/bulk`, 'PATCH', fxA.owner.accessToken, {
      action: 'ASSIGN',
      userId: outsider.user.id,
      items: [{ cardId: cA.id, updatedAt: cA.updatedAt }],
    });
    assert.equal(badAssignee.status, 403);

    await prisma.board.update({ where: { id: fxB.board.id }, data: { archivedAt: new Date() } });
    const archivedRes = await call(`/boards/${fxB.board.id}/cards/bulk`, 'PATCH', fxB.owner.accessToken, {
      action: 'ARCHIVE',
      items: [{ cardId: randomUUID(), updatedAt: new Date().toISOString() }],
    });
    assert.equal(archivedRes.status, 403);
    assert.equal(archivedRes.body.error.code, 'RESOURCE_ARCHIVED');
  });

  it('MOVE handles ordering, same-list skip, blocked DONE, stale OCC, cross-board card, and emits once', async () => {
    const fxA = await createFixture();
    const fxB = await createFixture();
    const prereq = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Prereq');
    const c1 = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Move 1');
    const c2 = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Move 2');
    const blocked = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Blocked');
    const stale = await createCard(fxA.owner.accessToken, fxA.todo.id, 'Stale');
    const alreadyDone = await createCard(fxA.owner.accessToken, fxA.done.id, 'Already done');
    const foreignCard = await createCard(fxB.owner.accessToken, fxB.todo.id, 'Foreign');

    const depRes = await call(`/cards/${blocked.id}/dependencies`, 'POST', fxA.owner.accessToken, {
      dependsOnCardId: prereq.id,
    });
    assert.equal(depRes.status, 201);

    // Bump stale card once so old updatedAt conflicts.
    await call(`/cards/${stale.id}`, 'PATCH', fxA.owner.accessToken, {
      priority: 'LOW',
      updatedAt: stale.updatedAt,
    });

    boardEvents.length = 0;
    const res = await call(`/boards/${fxA.board.id}/cards/bulk`, 'PATCH', fxA.owner.accessToken, {
      action: 'MOVE',
      targetListId: fxA.done.id,
      items: [
        { cardId: c1.id, updatedAt: c1.updatedAt },
        { cardId: c2.id, updatedAt: c2.updatedAt },
        { cardId: alreadyDone.id, updatedAt: alreadyDone.updatedAt },
        { cardId: blocked.id, updatedAt: blocked.updatedAt },
        { cardId: stale.id, updatedAt: stale.updatedAt },
        { cardId: foreignCard.id, updatedAt: foreignCard.updatedAt },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const data = res.body.data;
    assert.equal(data.action, 'MOVE');
    assert.deepEqual(
      data.succeeded.map((s: any) => [s.cardId, Boolean(s.skipped)]),
      [
        [c1.id, false],
        [c2.id, false],
        [alreadyDone.id, true],
      ],
    );
    const failedMap = new Map(data.failed.map((f: any) => [f.cardId, f.code]));
    assert.equal(failedMap.get(blocked.id), 'DEPENDENCY_NOT_MET');
    assert.equal(failedMap.get(stale.id), 'CARD_CONFLICT');
    assert.equal(failedMap.get(foreignCard.id), 'NOT_FOUND');

    // Verify submitted order preserved at bottom of DONE list & foreign card untouched.
    const [dbC1, dbC2, dbForeign] = await Promise.all([
      prisma.card.findUnique({ where: { id: c1.id } }),
      prisma.card.findUnique({ where: { id: c2.id } }),
      prisma.card.findUnique({ where: { id: foreignCard.id } }),
    ]);
    assert.equal(dbC1?.listId, fxA.done.id);
    assert.equal(dbC2?.listId, fxA.done.id);
    assert.ok((dbC2?.position ?? 0) > (dbC1?.position ?? 0));
    assert.equal(dbForeign?.listId, fxB.todo.id);

    // Exactly one board realtime emit for the whole batch.
    const moveEmits = boardEvents.filter((e) => e.boardId === fxA.board.id);
    assert.equal(moveEmits.length, 1);
    assert.equal(moveEmits[0].change, 'CARD_MOVED');
  });

  it('PRIORITY updates changed cards, skips matching priority without emitting when pure no-op', async () => {
    const { owner, board, todo } = await createFixture();
    const c1 = await createCard(owner.accessToken, todo.id, 'P1', 'LOW');
    const c2 = await createCard(owner.accessToken, todo.id, 'P2', 'HIGH');

    boardEvents.length = 0;
    const noop = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      items: [{ cardId: c2.id, updatedAt: c2.updatedAt }],
    });
    assert.equal(noop.status, 200);
    assert.equal(noop.body.data.succeeded[0].skipped, true);
    assert.equal(boardEvents.filter((e) => e.boardId === board.id).length, 0);

    const res = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      items: [
        { cardId: c1.id, updatedAt: c1.updatedAt },
        { cardId: c2.id, updatedAt: c2.updatedAt },
      ],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.data.succeeded.map((s: any) => [s.cardId, Boolean(s.skipped)]),
      [
        [c1.id, false],
        [c2.id, true],
      ],
    );
    assert.equal(boardEvents.filter((e) => e.boardId === board.id).length, 1);
  });

  it('ASSIGN & UNASSIGN are idempotent, skip duplicate notifications, and emit once', async () => {
    const { owner, workspace, board, todo } = await createFixture();
    const member = await createActor('bulk-member');
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: 'MEMBER' },
    });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: 'MEMBER' },
    });

    const c1 = await createCard(owner.accessToken, todo.id, 'Assign 1');
    const c2 = await createCard(owner.accessToken, todo.id, 'Assign 2');

    // Pre-assign c1.
    const pre = await call(`/cards/${c1.id}/assignments`, 'POST', owner.accessToken, {
      userId: member.user.id,
    });
    assert.equal(pre.status, 201);
    const c1Fresh = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });

    userEvents.length = 0;
    boardEvents.length = 0;
    const assignRes = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'ASSIGN',
      userId: member.user.id,
      items: [
        { cardId: c1.id, updatedAt: c1Fresh.updatedAt.toISOString() },
        { cardId: c2.id, updatedAt: c2.updatedAt },
      ],
    });
    assert.equal(assignRes.status, 200, JSON.stringify(assignRes.body));
    assert.deepEqual(
      assignRes.body.data.succeeded.map((s: any) => [s.cardId, Boolean(s.skipped)]),
      [
        [c1.id, true],
        [c2.id, false],
      ],
    );
    // Skipped card updatedAt untouched; only 1 new notification emit.
    const c1After = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });
    assert.equal(c1After.updatedAt.getTime(), c1Fresh.updatedAt.getTime());
    const notifs = await prisma.notification.findMany({ where: { userId: member.user.id, boardId: board.id } });
    assert.equal(notifs.length, 2); // 1 from pre-assign + 1 from c2 only
    assert.equal(userEvents.filter((e) => e.userId === member.user.id).length, 1);
    assert.equal(boardEvents.filter((e) => e.boardId === board.id).length, 1);

    const c2Fresh = await prisma.card.findUniqueOrThrow({ where: { id: c2.id } });
    const c3 = await createCard(owner.accessToken, todo.id, 'Unassigned');
    boardEvents.length = 0;
    const unassignRes = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'UNASSIGN',
      userId: member.user.id,
      items: [
        { cardId: c2.id, updatedAt: c2Fresh.updatedAt.toISOString() },
        { cardId: c3.id, updatedAt: c3.updatedAt },
      ],
    });
    assert.equal(unassignRes.status, 200);
    assert.deepEqual(
      unassignRes.body.data.succeeded.map((s: any) => [s.cardId, Boolean(s.skipped)]),
      [
        [c2.id, false],
        [c3.id, true],
      ],
    );
    assert.equal(boardEvents.filter((e) => e.boardId === board.id).length, 1);
  });

  it('ARCHIVE archives valid cards, rejects already-archived and stale OCC', async () => {
    const { owner, board, todo } = await createFixture();
    const c1 = await createCard(owner.accessToken, todo.id, 'Archive 1');
    const c2 = await createCard(owner.accessToken, todo.id, 'Already archived');
    const c3 = await createCard(owner.accessToken, todo.id, 'Stale archive');

    await call(`/cards/${c2.id}/archive`, 'PATCH', owner.accessToken);
    const c2Fresh = await prisma.card.findUniqueOrThrow({ where: { id: c2.id } });
    await call(`/cards/${c3.id}`, 'PATCH', owner.accessToken, {
      priority: 'URGENT',
      updatedAt: c3.updatedAt,
    });

    boardEvents.length = 0;
    const res = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'ARCHIVE',
      items: [
        { cardId: c1.id, updatedAt: c1.updatedAt },
        { cardId: c2.id, updatedAt: c2Fresh.updatedAt.toISOString() },
        { cardId: c3.id, updatedAt: c3.updatedAt },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.succeeded.length, 1);
    assert.equal(res.body.data.succeeded[0].cardId, c1.id);
    const failedMap = new Map(res.body.data.failed.map((f: any) => [f.cardId, f.code]));
    assert.equal(failedMap.get(c2.id), 'CARD_ALREADY_ARCHIVED');
    assert.equal(failedMap.get(c3.id), 'CARD_CONFLICT');
    const archivedEmits = boardEvents.filter((e) => e.boardId === board.id);
    assert.equal(archivedEmits.length, 1);
    assert.equal(archivedEmits[0].change, 'CARD_ARCHIVED');
  });

  it('returns HTTP 200 and still emits user notifications if post-commit emitBoardChange rejects', async () => {
    const { owner, workspace, board, todo } = await createFixture();
    const member = await createActor('bulk-emit-fail-member');
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: 'MEMBER' },
    });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: 'MEMBER' },
    });
    const c1 = await createCard(owner.accessToken, todo.id, 'Emit fail card');

    const localUserEvents: Array<{ userId: string; change: string }> = [];
    const restoreThrowingGateway = registerRealtimeGateway({
      emitBoardChange: async () => {
        throw new Error('Redis unavailable');
      },
      emitWorkspaceChange: async () => {},
      emitUserChange: (userId, change) => {
        localUserEvents.push({ userId, change });
      },
      emitAiProposalUpdated: () => {},
      disconnectSession: async () => {},
      disconnectUser: async () => {},
      disconnectBoard: async () => {},
      disconnectWorkspace: async () => {},
    });

    try {
      const res = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
        action: 'ASSIGN',
        userId: member.user.id,
        items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.data.succeeded.length, 1);
      assert.equal(localUserEvents.filter((e) => e.userId === member.user.id).length, 1);
    } finally {
      restoreThrowingGateway();
      unregisterGateway = registerRealtimeGateway({
        emitBoardChange: async (event) => {
          boardEvents.push(event);
        },
        emitWorkspaceChange: async () => {},
        emitUserChange: (userId, change) => {
          userEvents.push({ userId, change });
        },
        emitAiProposalUpdated: () => {},
        disconnectSession: async () => {},
        disconnectUser: async () => {},
        disconnectBoard: async () => {},
        disconnectWorkspace: async () => {},
      });
    }
  });

  it('re-checks requireBoardAssignee inside each per-card transaction on ASSIGN', async () => {
    const { owner, workspace, board, todo } = await createFixture();
    const member = await createActor('bulk-toctou-member');
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: 'MEMBER' },
    });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: 'MEMBER' },
    });
    const c1 = await createCard(owner.accessToken, todo.id, 'TOCTOU 1');
    const c2 = await createCard(owner.accessToken, todo.id, 'TOCTOU 2');

    // Intercept the 3rd transaction (card 2) to revoke board membership mid-batch after card 1 commits.
    const originalTx = prisma.$transaction.bind(prisma);
    let txCount = 0;
    let revoked = false;
    (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction = (async (
      ...args: Parameters<typeof prisma.$transaction>
    ) => {
      txCount += 1;
      if (txCount === 3 && !revoked) {
        revoked = true;
        await prisma.boardMembership.deleteMany({
          where: { boardId: board.id, userId: member.user.id },
        });
      }
      return (originalTx as (...a: unknown[]) => unknown)(...args);
    }) as typeof prisma.$transaction;

    try {
      const result = await bulkUpdateCards(owner.user.id, board.id, {
        action: 'ASSIGN',
        userId: member.user.id,
        items: [
          { cardId: c1.id, updatedAt: new Date(c1.updatedAt) },
          { cardId: c2.id, updatedAt: new Date(c2.updatedAt) },
        ],
      });
      assert.deepEqual(
        result.succeeded.map((s) => s.cardId),
        [c1.id],
      );
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0].cardId, c2.id);
      const assignmentOnC2 = await prisma.cardAssignment.findUnique({
        where: { cardId_userId: { cardId: c2.id, userId: member.user.id } },
      });
      assert.equal(assignmentOnC2, null);
    } finally {
      (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction = originalTx;
    }
  });

  it('handles UNASSIGN random UUID, WORKSPACE_FROZEN, self-assign without notification, and strict schema', async () => {
    const { owner, workspace, board, todo } = await createFixture();
    const c1 = await createCard(owner.accessToken, todo.id, 'Minor coverage card');

    // Unknown action & strict extra key rejected with 400
    const badAction = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'DELETE_ALL',
      items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
    });
    assert.equal(badAction.status, 400);

    const extraKey = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'HIGH',
      extra: true,
      items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
    });
    assert.equal(extraKey.status, 400);

    // UNASSIGN non-member / random UUID returns skipped: true (Task 1 Ruling)
    const unassignUnknown = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'UNASSIGN',
      userId: randomUUID(),
      items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
    });
    assert.equal(unassignUnknown.status, 200);
    assert.equal(unassignUnknown.body.data.succeeded[0].skipped, true);

    // Self-assign creates 0 notifications and 0 user realtime emits
    userEvents.length = 0;
    const selfAssign = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'ASSIGN',
      userId: owner.user.id,
      items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
    });
    assert.equal(selfAssign.status, 200);
    assert.equal(selfAssign.body.data.succeeded[0].skipped, undefined);
    const selfNotifs = await prisma.notification.findMany({
      where: { userId: owner.user.id, boardId: board.id },
    });
    assert.equal(selfNotifs.length, 0);
    assert.equal(userEvents.filter((e) => e.userId === owner.user.id).length, 0);

    // Frozen workspace rejects with 403 WORKSPACE_FROZEN
    await prisma.workspace.update({ where: { id: workspace.id }, data: { isFrozen: true } });
    const frozenRes = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'ARCHIVE',
      items: [{ cardId: c1.id, updatedAt: selfAssign.body.data.succeeded[0].updatedAt }],
    });
    assert.equal(frozenRes.status, 403);
    assert.equal(frozenRes.body.error.code, 'WORKSPACE_FROZEN');
  });

  it('normalizes UUID casing before dedup and same-list/self-assign checks without mutating cards', async () => {
    const { owner, board, todo } = await createFixture();
    const c1 = await createCard(owner.accessToken, todo.id, 'UUID casing card', 'LOW');
    const c1Before = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });

    // 1. Duplicate cardId differing only by case must be rejected with 400 before any mutation.
    const caseDupe = await call(`/boards/${board.id}/cards/bulk`, 'PATCH', owner.accessToken, {
      action: 'PRIORITY',
      priority: 'URGENT',
      items: [
        { cardId: c1.id.toLowerCase(), updatedAt: c1.updatedAt },
        { cardId: c1.id.toUpperCase(), updatedAt: c1.updatedAt },
      ],
    });
    assert.equal(caseDupe.status, 400, JSON.stringify(caseDupe.body));
    const c1AfterDupe = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });
    assert.equal(c1AfterDupe.priority, c1Before.priority);
    assert.equal(c1AfterDupe.updatedAt.getTime(), c1Before.updatedAt.getTime());

    // 2. MOVE to the same list using uppercase UUIDs (boardId, targetListId, cardId) must skip without moving.
    boardEvents.length = 0;
    const sameListUpper = await call(
      `/boards/${board.id.toUpperCase()}/cards/bulk`,
      'PATCH',
      owner.accessToken,
      {
        action: 'MOVE',
        targetListId: todo.id.toUpperCase(),
        items: [{ cardId: c1.id.toUpperCase(), updatedAt: c1.updatedAt }],
      },
    );
    assert.equal(sameListUpper.status, 200, JSON.stringify(sameListUpper.body));
    assert.equal(sameListUpper.body.data.succeeded.length, 1);
    assert.equal(sameListUpper.body.data.succeeded[0].cardId, c1.id.toLowerCase());
    assert.equal(sameListUpper.body.data.succeeded[0].skipped, true);
    assert.equal(sameListUpper.body.data.failed.length, 0);
    const c1AfterMove = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });
    assert.equal(c1AfterMove.position, c1Before.position);
    assert.equal(c1AfterMove.updatedAt.getTime(), c1Before.updatedAt.getTime());
    assert.equal(boardEvents.filter((e) => e.boardId === board.id).length, 0);

    // 3. Direct service call with uppercase targetListId/boardId/cardId also skips without mutating.
    const directMove = await bulkUpdateCards(owner.user.id, board.id.toUpperCase(), {
      action: 'MOVE',
      targetListId: todo.id.toUpperCase(),
      items: [{ cardId: c1.id.toUpperCase(), updatedAt: new Date(c1.updatedAt) }],
    });
    assert.equal(directMove.succeeded.length, 1);
    assert.equal(directMove.succeeded[0].skipped, true);
    assert.equal(directMove.succeeded[0].cardId, c1.id.toLowerCase());
    const c1AfterDirect = await prisma.card.findUniqueOrThrow({ where: { id: c1.id } });
    assert.equal(c1AfterDirect.position, c1Before.position);
    assert.equal(c1AfterDirect.updatedAt.getTime(), c1Before.updatedAt.getTime());

    // 4. Self-assign with uppercase userId creates 0 notifications and 0 user realtime emits.
    userEvents.length = 0;
    const selfAssignUpper = await call(
      `/boards/${board.id}/cards/bulk`,
      'PATCH',
      owner.accessToken,
      {
        action: 'ASSIGN',
        userId: owner.user.id.toUpperCase(),
        items: [{ cardId: c1.id, updatedAt: c1.updatedAt }],
      },
    );
    assert.equal(selfAssignUpper.status, 200, JSON.stringify(selfAssignUpper.body));
    const selfNotifs = await prisma.notification.findMany({
      where: { userId: owner.user.id, boardId: board.id },
    });
    assert.equal(selfNotifs.length, 0);
    assert.equal(userEvents.filter((e) => e.userId === owner.user.id).length, 0);
  });
});
