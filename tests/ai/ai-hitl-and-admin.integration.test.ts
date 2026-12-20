import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import {
  AiActionType,
  AiProposalStatus,
  BoardRole,
  SystemRole,
  UserStatus,
  WorkspaceRole,
} from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';
import { scanOutputWithFirewall } from '../../src/modules/ai/utils/prompt-firewall.util.js';
import { redactSecrets } from '../../src/modules/knowledge-base/utils/secret-redaction.util.js';

describe('WS-4 AI/HITL (be#12) & WS-5 System Admin + TC-HITL-01..06 (be#13)', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let appServer: Server;
  let aiStubServer: Server;
  let baseUrl: string;
  const originalAiUrl = process.env.AI_SERVICE_URL;
  const originalAiKey = process.env.AI_SERVICE_API_KEY;
  const originalInternalKey = process.env.INTERNAL_SERVICE_KEY;

  let stubProposalListId = '';

  before(async () => {
    const aiStub = express();
    aiStub.use(express.json({ limit: '256kb' }));
    aiStub.post('/v1/agent/chat/stream', (req, res) => {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.flushHeaders();
      const boardId = req.body.board_id;
      res.write(
        `event: start\ndata: ${JSON.stringify({ request_id: 'r1', board_id: boardId })}\n\n`,
      );
      res.write(
        `event: delta\ndata: ${JSON.stringify({ text: 'Here is a plan (token ghp_leaked1234567890).' })}\n\n`,
      );
      res.write(
        `event: done\ndata: ${JSON.stringify({
          answer: 'Here is a plan (token ghp_leaked1234567890 and AIzaSySecretKey1234567890).',
          citations: [],
          tool_calls: [],
          is_persisted: false,
          proposals: [
            {
              actionType: 'CREATE_CARD',
              summary: 'Create Sprint Kickoff card',
              payload: { listId: stubProposalListId, title: 'Sprint Kickoff' },
            },
          ],
        })}\n\n`,
      );
      res.end();
    });

    aiStubServer = aiStub.listen(0);
    await new Promise<void>((resolve) => aiStubServer.once('listening', resolve));
    const aiAddr = aiStubServer.address();
    if (!aiAddr || typeof aiAddr === 'string') throw new Error('AI stub failed');

    process.env.AI_SERVICE_URL = `http://127.0.0.1:${aiAddr.port}`;
    process.env.AI_SERVICE_API_KEY = 'ws4-ai-key';
    process.env.INTERNAL_SERVICE_KEY = 'ws4-internal-key';

    appServer = app.listen(0);
    await new Promise<void>((resolve) => appServer.once('listening', resolve));
    const addr = appServer.address();
    if (!addr || typeof addr === 'string') throw new Error('App failed');
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    process.env.AI_SERVICE_URL = originalAiUrl;
    process.env.AI_SERVICE_API_KEY = originalAiKey;
    process.env.INTERNAL_SERVICE_KEY = originalInternalKey;
    await prisma.systemSetting.upsert({
      where: { id: 'default' },
      update: { isAiDisabled: false, maintenanceMessage: null },
      create: { id: 'default', isAiDisabled: false },
    });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => aiStubServer.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function createActor(name: string, systemRole: SystemRole = SystemRole.USER) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@ws45.test`, fullName: name, systemRole },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, token: tokens.accessToken };
  }

  async function createFixture() {
    const admin = await createActor('sysadmin', SystemRole.SYSTEM_ADMIN);
    const owner = await createActor('owner');
    const pm = await createActor('pm');
    const member = await createActor('member');

    const workspace = await createWorkspace(owner.user.id, { name: `WS45 ${randomUUID()}` });
    workspaceIds.push(workspace.id);
    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId: workspace.id, userId: pm.user.id, role: WorkspaceRole.MEMBER },
        { workspaceId: workspace.id, userId: member.user.id, role: WorkspaceRole.MEMBER },
      ],
    });
    const board = await createBoard(owner.user.id, workspace.id, { name: `B45 ${randomUUID()}` });
    await prisma.boardMembership.deleteMany({ where: { boardId: board.id, role: BoardRole.PM } });
    await prisma.boardMembership.createMany({
      data: [
        { boardId: board.id, userId: pm.user.id, role: BoardRole.PM },
        { boardId: board.id, userId: member.user.id, role: BoardRole.MEMBER },
      ],
    });
    const todoList = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'TODO' },
    });
    const doneList = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'DONE' },
    });
    return { admin, owner, pm, member, workspace, board, todoList, doneList };
  }

  it('supports specialty APIs, internal board context APIs, and AI SSE proxy with RBAC & redaction', async () => {
    const { pm, member, board, todoList } = await createFixture();
    stubProposalListId = todoList.id;

    // 1. Specialty APIs
    const meRes = await fetch(`${baseUrl}/auth/me`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${member.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        headline: 'Backend Engineer',
        skills: ['TypeScript', 'PostgreSQL'],
        bio: 'Builds reliable APIs',
      }),
    });
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as { data: { headline: string; skills: string[] } };
    assert.equal(meJson.data.headline, 'Backend Engineer');
    assert.deepEqual(meJson.data.skills, ['TypeScript', 'PostgreSQL']);

    const memberPatchRes = await fetch(`${baseUrl}/boards/${board.id}/members/${member.user.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${pm.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        specialty: 'API Lead',
        skills: ['Node.js'],
        maxActiveCards: 8,
        githubUsername: 'dev-octo',
      }),
    });
    assert.equal(memberPatchRes.status, 200);
    const memberPatchJson = (await memberPatchRes.json()) as {
      data: { specialty: string; maxActiveCards: number; githubUsername: string };
    };
    assert.equal(memberPatchJson.data.specialty, 'API Lead');
    assert.equal(memberPatchJson.data.maxActiveCards, 8);
    assert.equal(memberPatchJson.data.githubUsername, 'dev-octo');

    // Member cannot edit board member specialty
    const forbiddenMemberPatch = await fetch(
      `${baseUrl}/boards/${board.id}/members/${member.user.id}`,
      {
        method: 'PATCH',
        headers: { authorization: `Bearer ${member.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ specialty: 'Hacker' }),
      },
    );
    assert.equal(forbiddenMemberPatch.status, 403);

    // 2. Internal Board Context APIs
    await prisma.quickNote.create({
      data: { userId: member.user.id, content: 'Remember to benchmark pgvector' },
    });
    const internal = (path: string, key = 'ws4-internal-key') =>
      fetch(`${baseUrl}/internal/boards/${board.id}/${path}`, {
        headers: { 'x-internal-service-key': key },
      });
    assert.equal((await internal('summary', 'bad-key')).status, 401);

    const summary = (await (await internal('summary')).json()) as {
      board_id: string;
      lists: unknown[];
    };
    assert.equal(summary.board_id, board.id);
    assert.ok(summary.lists.length >= 3);

    const cardsSearch = (await (await internal('cards/search?limit=10')).json()) as {
      board_id: string;
      cards: unknown[];
    };
    assert.equal(cardsSearch.board_id, board.id);

    // Without user_id, personal unconverted QuickNotes of members are NOT leaked
    const leakedNotes = (await (await internal('quick-notes?query=pgvector')).json()) as {
      board_id: string;
      items: Array<{ content: string }>;
    };
    assert.equal(leakedNotes.board_id, board.id);
    assert.equal(leakedNotes.items.length, 0);

    // With explicit requesting board member user_id, their own unconverted note is returned
    const scopedNotes = (await (
      await internal(`quick-notes?query=pgvector&user_id=${member.user.id}`)
    ).json()) as {
      board_id: string;
      items: Array<{ content: string }>;
    };
    assert.equal(scopedNotes.board_id, board.id);
    assert.equal(scopedNotes.items.length, 1);

    // Bearer auth or AI_SERVICE_API_KEY must be rejected on internal routes
    const bearerRes = await fetch(`${baseUrl}/internal/boards/${board.id}/summary`, {
      headers: { authorization: 'Bearer ws4-internal-key' },
    });
    assert.equal(bearerRes.status, 401);

    const workload = (await (await internal('members-workload')).json()) as {
      board_id: string;
      members: Array<{ specialty: string | null; email?: string }>;
    };
    assert.equal(workload.board_id, board.id);
    assert.ok(workload.members.some((m) => m.specialty === 'API Lead'));
    assert.ok(workload.members.every((m) => m.email === undefined));

    // 3. AI SSE Proxy: PM gets persisted proposal; Member gets read-only (0 proposals)
    const pmChatRes = await fetch(`${baseUrl}/boards/${board.id}/ai/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pm.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Plan the sprint' }),
    });
    assert.equal(pmChatRes.status, 200);
    assert.equal(pmChatRes.headers.get('x-accel-buffering'), 'no');
    const pmSse = await pmChatRes.text();
    assert.ok(pmSse.includes('event: persisted'));
    assert.ok(!pmSse.includes('ghp_leaked1234567890'));
    assert.ok(!pmSse.includes('AIzaSySecretKey'));
    const pmPersistedLine = pmSse.split('\n\n').find((block) => block.includes('event: persisted'));
    const pmPersistedData = JSON.parse(pmPersistedLine!.split('data: ')[1]!) as {
      messageId: string;
      proposalIds: string[];
    };
    assert.equal(pmPersistedData.proposalIds.length, 1);

    const memberChatRes = await fetch(`${baseUrl}/boards/${board.id}/ai/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${member.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Plan the sprint as member' }),
    });
    assert.equal(memberChatRes.status, 200);
    const memberSse = await memberChatRes.text();
    const memberPersistedLine = memberSse
      .split('\n\n')
      .find((block) => block.includes('event: persisted'));
    const memberPersistedData = JSON.parse(memberPersistedLine!.split('data: ')[1]!) as {
      proposalIds: string[];
    };
    assert.equal(memberPersistedData.proposalIds.length, 0);
  });

  it('passes TC-HITL-01..06 (approve, reject, idempotency, OCC, 24h TTL, Kill-Switch) & System Admin', async () => {
    const { admin, pm, member, workspace, board, todoList, doneList } = await createFixture();

    const makeProposal = (
      actionType: AiActionType,
      payloadJson: object,
      extra: { targetSnapshotsJson?: object; expiresAt?: Date } = {},
    ) =>
      prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: pm.user.id,
          actionType,
          status: AiProposalStatus.PENDING,
          summary: `Test ${actionType}`,
          payloadJson,
          ...(extra.targetSnapshotsJson ? { targetSnapshotsJson: extra.targetSnapshotsJson } : {}),
          expiresAt: extra.expiresAt ?? new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });

    const decide = (proposalId: string, token: string, body: object, idempotencyKey?: string) =>
      fetch(`${baseUrl}/boards/${board.id}/ai/proposals/${proposalId}/decide`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      });

    // TC-HITL-01 + TC-HITL-03: Approve CREATE_CARD with editedPayload + Idempotency replay
    const p1 = await makeProposal(AiActionType.CREATE_CARD, {
      listId: todoList.id,
      title: 'Original Title',
    });
    // Member blocked from approving
    assert.equal((await decide(p1.id, member.token, { decision: 'APPROVE' })).status, 403);

    const idemKey = `idem-${randomUUID()}`;
    const approve1 = await decide(
      p1.id,
      pm.token,
      { decision: 'APPROVE', editedPayload: { listId: todoList.id, title: 'Edited Title' } },
      idemKey,
    );
    assert.equal(approve1.status, 200);
    const approve1Json = (await approve1.json()) as {
      data: { result: { card: { id: string; title: string } }; idempotentReplay: boolean };
    };
    assert.equal(approve1Json.data.result.card.title, 'Edited Title');
    assert.equal(approve1Json.data.idempotentReplay, false);

    // Retry with same Idempotency-Key -> cached result, no duplicate card
    const replay = await decide(p1.id, pm.token, { decision: 'APPROVE' }, idemKey);
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as { data: { idempotentReplay: boolean } };
    assert.equal(replayJson.data.idempotentReplay, true);
    assert.equal(await prisma.card.count({ where: { boardId: board.id } }), 1);

    const card1Id = approve1Json.data.result.card.id;

    // Exercise remaining 6 actionTypes (BATCH, BREAKDOWN, RESCHEDULE, REASSIGN, LINK_DEPENDENCIES, MOVE_CARD)
    const pBatch = await makeProposal(AiActionType.CREATE_CARDS_BATCH, {
      cards: [{ listId: todoList.id, title: 'Blocker Card' }],
    });
    const batchRes = await decide(pBatch.id, pm.token, { decision: 'APPROVE' });
    assert.equal(batchRes.status, 200);
    const blockerId = (
      (await batchRes.json()) as { data: { result: { cards: Array<{ id: string }> } } }
    ).data.result.cards[0]!.id;

    const pBreakdown = await makeProposal(AiActionType.BREAKDOWN_CARD_TASKS, {
      cardId: card1Id,
      tasks: ['Subtask A', 'Subtask B'],
    });
    assert.equal((await decide(pBreakdown.id, pm.token, { decision: 'APPROVE' })).status, 200);

    const pResched = await makeProposal(AiActionType.RESCHEDULE_CARD, {
      cardId: card1Id,
      dueDate: new Date(Date.now() + 86400_000).toISOString(),
    });
    assert.equal((await decide(pResched.id, pm.token, { decision: 'APPROVE' })).status, 200);

    const pReassign = await makeProposal(AiActionType.REASSIGN_CARD, {
      cardId: card1Id,
      assigneeIds: [member.user.id],
    });
    assert.equal((await decide(pReassign.id, pm.token, { decision: 'APPROVE' })).status, 200);

    const pLink = await makeProposal(AiActionType.LINK_DEPENDENCIES, {
      links: [{ cardId: card1Id, dependsOnCardId: blockerId }],
    });
    assert.equal((await decide(pLink.id, pm.token, { decision: 'APPROVE' })).status, 200);

    // MOVE_CARD to DONE blocked while blocker is still TODO
    const pMoveBlocked = await makeProposal(AiActionType.MOVE_CARD, {
      cardId: card1Id,
      targetListId: doneList.id,
    });
    assert.equal((await decide(pMoveBlocked.id, pm.token, { decision: 'APPROVE' })).status, 409);

    // Complete blocker, then MOVE_CARD to DONE succeeds
    await prisma.card.update({ where: { id: blockerId }, data: { listId: doneList.id } });
    assert.equal((await decide(pMoveBlocked.id, pm.token, { decision: 'APPROVE' })).status, 200);

    // TC-HITL-02: Reject
    const pReject = await makeProposal(AiActionType.CREATE_CARD, {
      listId: todoList.id,
      title: 'Should Not Exist',
    });
    assert.equal((await decide(pReject.id, pm.token, { decision: 'REJECT' })).status, 200);
    assert.equal(
      await prisma.card.count({ where: { boardId: board.id, title: 'Should Not Exist' } }),
      0,
    );

    // TC-HITL-04: Multi-Card OCC conflict
    const pOcc = await makeProposal(
      AiActionType.RESCHEDULE_CARD,
      { cardId: card1Id, dueDate: null },
      { targetSnapshotsJson: { [card1Id]: '2020-01-01T00:00:00.000Z' } },
    );
    const occRes = await decide(pOcc.id, pm.token, { decision: 'APPROVE' });
    assert.equal(occRes.status, 409);

    // TC-HITL-05: 24h TTL expired
    const pExpired = await makeProposal(
      AiActionType.CREATE_CARD,
      { listId: todoList.id, title: 'Too Late' },
      { expiresAt: new Date(Date.now() - 1000) },
    );
    const expRes = await decide(pExpired.id, pm.token, { decision: 'APPROVE' });
    assert.equal(expRes.status, 410);
    assert.equal(
      (await prisma.aiProposal.findUniqueOrThrow({ where: { id: pExpired.id } })).status,
      AiProposalStatus.EXPIRED,
    );

    // TC-HITL-06: System Admin Kill-Switch blocks AI & RAG
    // Non-admin blocked
    assert.equal(
      (
        await fetch(`${baseUrl}/system-admin/ai/kill-switch`, {
          headers: { authorization: `Bearer ${pm.token}` },
        })
      ).status,
      403,
    );
    const ksOn = await fetch(`${baseUrl}/system-admin/ai/kill-switch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ isAiDisabled: true, maintenanceMessage: 'Emergency maintenance' }),
    });
    assert.equal(ksOn.status, 200);
    assert.equal(
      (
        await fetch(`${baseUrl}/boards/${board.id}/ai/chat`, {
          method: 'POST',
          headers: { authorization: `Bearer ${pm.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ question: 'blocked?' }),
        })
      ).status,
      503,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/boards/${board.id}/rag/query`, {
          method: 'POST',
          headers: { authorization: `Bearer ${pm.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ question: 'blocked?' }),
        })
      ).status,
      503,
    );

    // Re-enable AI
    const ksOff = await fetch(`${baseUrl}/system-admin/ai/kill-switch`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ isAiDisabled: false }),
    });
    assert.equal(ksOff.status, 200);

    // System Admin: Users list & Lock/Unlock + Workspaces list & Freeze/Unfreeze
    assert.equal(
      (
        await fetch(`${baseUrl}/system-admin/users/${admin.user.id}/status`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ status: UserStatus.LOCKED }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/system-admin/users/${member.user.id}/status`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ status: UserStatus.LOCKED }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/system-admin/workspaces/${workspace.id}/freeze`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ isFrozen: true }),
        })
      ).status,
      200,
    );
    assert.equal(
      (await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).isFrozen,
      true,
    );
  });

  it('approves all 7 ai@staging proposal_tools.py payloads, prevents double-approve races, validates board members & preserves search filters', async () => {
    const { pm, member, board, todoList } = await createFixture();
    const inProgressList = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'IN_PROGRESS' },
    });
    const outsider = await prisma.user.create({
      data: {
        email: `outsider-${randomUUID()}@nexora.test`,
        fullName: 'Outsider User',
        passwordHash: 'hashed',
        status: UserStatus.ACTIVE,
      },
    });
    userIds.push(outsider.id);

    const makeProposal = (actionType: AiActionType, payloadJson: object) =>
      prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: pm.user.id,
          actionType,
          status: AiProposalStatus.PENDING,
          summary: `AI staging ${actionType}`,
          payloadJson,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });

    const decide = (proposalId: string, body: object) =>
      fetch(`${baseUrl}/boards/${board.id}/ai/proposals/${proposalId}/decide`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${pm.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    // 1. CREATE_CARD with omitted listId (falls back to TODO list) & suggestedAssigneeIds
    const pCreate = await makeProposal(AiActionType.CREATE_CARD, {
      title: 'Auth PKCE Card',
      suggestedAssigneeIds: [member.user.id],
      dueDate: '2026-12-28',
    });
    const resCreate = await decide(pCreate.id, { decision: 'APPROVE' });
    assert.equal(resCreate.status, 200);
    const createdCard = (
      (await resCreate.json()) as { data: { result: { card: { id: string; listId: string } } } }
    ).data.result.card;
    assert.equal(createdCard.listId, todoList.id);
    assert.equal(
      await prisma.cardAssignment.count({
        where: { cardId: createdCard.id, userId: member.user.id },
      }),
      1,
    );

    // 2. CREATE_CARDS_BATCH with ai@staging { items: [{ clientKey, title, suggestedAssigneeIds }] }
    const pBatch = await makeProposal(AiActionType.CREATE_CARDS_BATCH, {
      items: [
        { clientKey: 'k1', title: 'Alpha Batch Card', suggestedAssigneeIds: [member.user.id] },
        { clientKey: 'k2', title: 'Beta Batch Card' },
      ],
    });
    const resBatch = await decide(pBatch.id, { decision: 'APPROVE' });
    assert.equal(resBatch.status, 200);
    const batchCards = (
      (await resBatch.json()) as { data: { result: { cards: Array<{ id: string }> } } }
    ).data.result.cards;
    assert.equal(batchCards.length, 2);

    // 3. BREAKDOWN_CARD_TASKS with ai@staging { cardId, items: [{ clientKey, title, position }] }
    const pBreakdown = await makeProposal(AiActionType.BREAKDOWN_CARD_TASKS, {
      cardId: createdCard.id,
      items: [
        { clientKey: 't2', title: 'Second Task', position: 2 },
        { clientKey: 't1', title: 'First Task', position: 1 },
      ],
    });
    assert.equal((await decide(pBreakdown.id, { decision: 'APPROVE' })).status, 200);
    const tasks = await prisma.task.findMany({
      where: { cardId: createdCard.id },
      orderBy: { position: 'asc' },
    });
    assert.deepEqual(
      tasks.map((t) => t.title),
      ['First Task', 'Second Task'],
    );

    // 4. RESCHEDULE_CARD with date-only YYYY-MM-DD + monotonic updatedAt bump
    const beforeResched = await prisma.card.findUniqueOrThrow({ where: { id: createdCard.id } });
    const pResched = await makeProposal(AiActionType.RESCHEDULE_CARD, {
      cardId: createdCard.id,
      startDate: '2026-12-25',
      dueDate: '2026-12-30',
    });
    assert.equal((await decide(pResched.id, { decision: 'APPROVE' })).status, 200);
    const afterResched = await prisma.card.findUniqueOrThrow({ where: { id: createdCard.id } });
    assert.ok(afterResched.updatedAt.getTime() > beforeResched.updatedAt.getTime());

    // 5. REASSIGN_CARD rejects non-board member, accepts suggestedAssigneeIds for board member
    const pBadReassign = await makeProposal(AiActionType.REASSIGN_CARD, {
      cardId: createdCard.id,
      suggestedAssigneeIds: [outsider.id],
    });
    assert.equal((await decide(pBadReassign.id, { decision: 'APPROVE' })).status, 400);

    const pReassign = await makeProposal(AiActionType.REASSIGN_CARD, {
      cardId: createdCard.id,
      suggestedAssigneeIds: [pm.user.id],
    });
    assert.equal((await decide(pReassign.id, { decision: 'APPROVE' })).status, 200);
    assert.equal(
      await prisma.cardAssignment.count({ where: { cardId: createdCard.id, userId: pm.user.id } }),
      1,
    );

    // 6. LINK_DEPENDENCIES with ai@staging { cardId, dependsOnCardIds }
    const pLink = await makeProposal(AiActionType.LINK_DEPENDENCIES, {
      cardId: createdCard.id,
      dependsOnCardIds: [batchCards[0]!.id],
    });
    assert.equal((await decide(pLink.id, { decision: 'APPROVE' })).status, 200);
    assert.equal(
      await prisma.cardDependency.count({
        where: { cardId: createdCard.id, dependsOnCardId: batchCards[0]!.id },
      }),
      1,
    );

    // 7. MOVE_CARD with insertion index position=0 & monotonic updatedAt
    const pMove = await makeProposal(AiActionType.MOVE_CARD, {
      cardId: createdCard.id,
      targetListId: inProgressList.id,
      position: 0,
    });
    assert.equal((await decide(pMove.id, { decision: 'APPROVE' })).status, 200);
    const moved = await prisma.card.findUniqueOrThrow({ where: { id: createdCard.id } });
    assert.equal(moved.listId, inProgressList.id);
    assert.equal(moved.position, 1024);

    // 8. Concurrent double-approve race without Idempotency-Key -> exactly 1 succeeds, 1 gets 409
    const pRace = await makeProposal(AiActionType.CREATE_CARD, {
      title: 'Race Condition Guard Card',
    });
    const [race1, race2] = await Promise.all([
      decide(pRace.id, { decision: 'APPROVE' }),
      decide(pRace.id, { decision: 'APPROVE' }),
    ]);
    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 409]);
    assert.equal(
      await prisma.card.count({ where: { boardId: board.id, title: 'Race Condition Guard Card' } }),
      1,
    );

    // 9. Internal cards/search with BOTH query AND is_overdue=false preserves query filter
    const searchRes = await fetch(
      `${baseUrl}/internal/boards/${board.id}/cards/search?query=Alpha&is_overdue=false`,
      { headers: { 'x-internal-service-key': 'ws4-internal-key' } },
    );
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      cards: Array<{ title: string; list_id: string; updated_at: string }>;
    };
    assert.equal(searchJson.cards.length, 1);
    assert.equal(searchJson.cards[0]!.title, 'Alpha Batch Card');
    assert.ok(searchJson.cards[0]!.list_id);
    assert.ok(searchJson.cards[0]!.updated_at);
  });

  it('enforces RBAC on security overview, panic-revokes tokens, and scans output with firewall', async () => {
    const { admin, member, board } = await createFixture();

    // Seed an active GitHubConnection & OAuthAccount token
    await prisma.gitHubConnection.create({
      data: {
        boardId: board.id,
        connectedBy: member.user.id,
        repoOwner: 'nexora-test',
        repoName: `repo-${randomUUID().slice(0, 8)}`,
        repoFullName: `nexora-test/repo-${randomUUID().slice(0, 8)}`,
        accessTokenEncrypted: 'encrypted-test-gh-token',
      },
    });
    await prisma.oAuthAccount.create({
      data: {
        userId: member.user.id,
        provider: 'GITHUB',
        providerAccountId: `gh-${randomUUID()}`,
        accessTokenEncrypted: 'encrypted-test-oauth-token',
      },
    });

    // 1. Non-admin gets 403
    const memberOverview = await fetch(`${baseUrl}/system-admin/security/overview`, {
      headers: { authorization: `Bearer ${member.token}` },
    });
    assert.equal(memberOverview.status, 403);

    const memberRevoke = await fetch(`${baseUrl}/system-admin/security/panic-revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${member.token}` },
    });
    assert.equal(memberRevoke.status, 403);

    // 2. SYSTEM_ADMIN gets 200 with exact SOC overview shape
    const adminOverview = await fetch(`${baseUrl}/system-admin/security/overview`, {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(adminOverview.status, 200);
    const overviewJson = (await adminOverview.json()) as {
      success: boolean;
      data: {
        firewall: { configured: boolean; reachable: boolean; metrics: unknown };
        vault: { provider: string; healthy: boolean; configured: boolean };
        gateway: { litellmConfigured: boolean; promptFirewallConfigured: boolean };
        tokens: { activeGithubConnections: number; activeOAuthAccounts: number };
      };
    };
    assert.equal(overviewJson.success, true);
    assert.equal(typeof overviewJson.data.firewall.configured, 'boolean');
    assert.equal(typeof overviewJson.data.firewall.reachable, 'boolean');
    assert.ok(['infisical', 'local-aes-256-gcm'].includes(overviewJson.data.vault.provider));
    assert.equal(typeof overviewJson.data.vault.healthy, 'boolean');
    assert.equal(typeof overviewJson.data.vault.configured, 'boolean');
    assert.equal(typeof overviewJson.data.gateway.litellmConfigured, 'boolean');
    assert.equal(typeof overviewJson.data.gateway.promptFirewallConfigured, 'boolean');
    assert.ok(overviewJson.data.tokens.activeGithubConnections >= 1);
    assert.ok(overviewJson.data.tokens.activeOAuthAccounts >= 1);

    // 3. SYSTEM_ADMIN panic-revoke requires { confirm: 'REVOKE_ALL' }
    const revokeNoConfirm = await fetch(`${baseUrl}/system-admin/security/panic-revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(revokeNoConfirm.status, 400);

    const revokeRes = await fetch(`${baseUrl}/system-admin/security/panic-revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'REVOKE_ALL' }),
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = (await revokeRes.json()) as {
      success: boolean;
      data: { revokedGithubTokens: number; revokedOAuthTokens: number; revokedAt: string };
    };
    assert.equal(revokeJson.success, true);
    assert.ok(revokeJson.data.revokedGithubTokens >= 1);
    assert.ok(revokeJson.data.revokedOAuthTokens >= 1);
    assert.ok(!Number.isNaN(Date.parse(revokeJson.data.revokedAt)));
    assert.equal(
      await prisma.gitHubConnection.count({
        where: { boardId: board.id, accessTokenEncrypted: { not: null } },
      }),
      0,
    );
    assert.equal(
      await prisma.gitHubConnection.count({
        where: { boardId: board.id, webhookStatus: 'REVOKED' },
      }),
      1,
    );
    assert.equal(
      await prisma.oAuthAccount.count({
        where: { userId: member.user.id, accessTokenEncrypted: { not: null } },
      }),
      0,
    );

    // 3b. Expanded redactSecrets covers PEM, JWT, conn strings, AWS key, and canary token
    const prevCanary = process.env.NEXORA_CANARY_TOKEN;
    try {
      process.env.NEXORA_CANARY_TOKEN = 'CANARY_SECRET_999';
      assert.equal(
        redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'),
        '[REDACTED]',
      );
      assert.equal(
        redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature_part_123'),
        '[REDACTED]',
      );
      assert.equal(redactSecrets('postgresql://user:pass@localhost:5432/db'), '[REDACTED]');
      assert.equal(redactSecrets('redis://:secret@localhost:6379/0'), '[REDACTED]');
      assert.equal(redactSecrets('AKIAIOSFODNN7EXAMPLE'), '[REDACTED]');
      assert.equal(redactSecrets('leak CANARY_SECRET_999 end'), 'leak [REDACTED] end');
    } finally {
      if (prevCanary === undefined) delete process.env.NEXORA_CANARY_TOKEN;
      else process.env.NEXORA_CANARY_TOKEN = prevCanary;
    }

    // 4. scanOutputWithFirewall: fail-open when unset, redacts when configured
    const prevFirewallUrl = process.env.PROMPT_FIREWALL_URL;
    try {
      delete process.env.PROMPT_FIREWALL_URL;
      const unsetResult = await scanOutputWithFirewall('hello world');
      assert.deepEqual(unsetResult, {
        redactedText: 'hello world',
        alertTriggered: false,
        canaryLeaked: false,
      });

      process.env.PROMPT_FIREWALL_URL = 'http://firewall.local:8090';
      const unreachableResult = await scanOutputWithFirewall('hello', async () => {
        throw new Error('ECONNREFUSED');
      });
      assert.deepEqual(unreachableResult, {
        redactedText: 'hello',
        alertTriggered: false,
        canaryLeaked: false,
      });

      const scanResult = await scanOutputWithFirewall('leak NEXORA_CANARY_TEST', async () => {
        return new Response(
          JSON.stringify({
            redacted_text: 'leak [REDACTED_CANARY_TOKEN]',
            alertTriggered: true,
            canary_leaked: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      assert.deepEqual(scanResult, {
        redactedText: 'leak [REDACTED_CANARY_TOKEN]',
        alertTriggered: true,
        canaryLeaked: true,
      });
    } finally {
      if (prevFirewallUrl === undefined) delete process.env.PROMPT_FIREWALL_URL;
      else process.env.PROMPT_FIREWALL_URL = prevFirewallUrl;
    }
  });
});
