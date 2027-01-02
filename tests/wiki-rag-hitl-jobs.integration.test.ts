import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  AiActionType,
  AiProposalStatus,
  AsyncJobStatus,
  BoardRole,
  ListStatusGroup,
  WikiVisibility,
  WorkspaceRole,
} from '@prisma/client';
import { prisma } from '../src/infrastructure/database/prisma.js';
import { closeQueues } from '../src/infrastructure/queue/queue.client.js';
import {
  decideWikiProposal,
  listWikiPageProposals,
  processAutoWikiDiffJob,
  requestAutoWikiUpdate,
} from '../src/modules/wiki/services/wiki-hitl.service.js';
import {
  buildUserRagScope,
  filterCitationsByScope,
} from '../src/modules/wiki/services/wiki-rag.service.js';
import { createWikiPage, updateWikiPage } from '../src/modules/wiki/services/wiki.service.js';
import { jobsRouter } from '../src/modules/jobs/routes/index.js';
import { signAccessToken } from '../src/modules/auth/utils/token.util.js';
import express from 'express';
import { errorMiddleware } from '../src/shared/middlewares/error.middleware.js';
import type { Server } from 'node:http';

describe('wiki RAG scope, HITL Auto-Wiki diff, and /api/v1/jobs (real PostgreSQL + Redis)', () => {
  const suffix = randomUUID().slice(0, 8);
  let workspaceId = '';
  let boardAId = '';
  let boardBId = '';
  let ownerId = '';
  let memberAId = '';
  let memberBId = '';
  let wsPageId = '';
  let boardAPageId = '';
  let restrictedPageId = '';
  let ownerToken = '';
  let memberAToken = '';
  let memberBToken = '';
  let server: Server;
  let baseUrl = '';

  before(async () => {
    const [owner, memberA, memberB] = await Promise.all([
      prisma.user.create({
        data: { email: `wiki-rag-owner-${suffix}@test.local`, fullName: 'RAG Owner' },
      }),
      prisma.user.create({
        data: { email: `wiki-rag-a-${suffix}@test.local`, fullName: 'RAG Member A' },
      }),
      prisma.user.create({
        data: { email: `wiki-rag-b-${suffix}@test.local`, fullName: 'RAG Member B' },
      }),
    ]);
    ownerId = owner.id;
    memberAId = memberA.id;
    memberBId = memberB.id;

    const ws = await prisma.workspace.create({
      data: { name: `Wiki RAG WS ${suffix}` },
    });
    workspaceId = ws.id;

    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId, userId: ownerId, role: WorkspaceRole.OWNER },
        { workspaceId, userId: memberAId, role: WorkspaceRole.MEMBER },
        { workspaceId, userId: memberBId, role: WorkspaceRole.MEMBER },
      ],
    });

    const [boardA, boardB] = await Promise.all([
      prisma.board.create({ data: { workspaceId, name: 'Board A' } }),
      prisma.board.create({ data: { workspaceId, name: 'Board B' } }),
    ]);
    boardAId = boardA.id;
    boardBId = boardB.id;

    await prisma.boardMembership.createMany({
      data: [
        { boardId: boardAId, userId: memberAId, role: BoardRole.PM, functionalRole: 'BE_DEV' },
        { boardId: boardBId, userId: memberBId, role: BoardRole.MEMBER, functionalRole: 'QA_TESTER' },
      ],
    });

    const doneList = await prisma.list.create({
      data: { boardId: boardAId, name: 'Done', statusGroup: ListStatusGroup.DONE, position: 1 },
    });
    await prisma.card.create({
      data: {
        boardId: boardAId,
        listId: doneList.id,
        cardKey: 'CARD-777',
        title: 'Finish permission-aware RAG',
        position: 1,
      },
    });

    const wsPage = await createWikiPage(ownerId, workspaceId, {
      title: 'Workspace Handbook',
      visibility: WikiVisibility.WORKSPACE,
      contentMarkdown: 'Company-wide engineering notes.',
      isPinned: false,
    });
    wsPageId = wsPage.id;

    const boardAPage = await createWikiPage(ownerId, workspaceId, {
      title: 'Board A Runbook',
      boardId: boardAId,
      visibility: WikiVisibility.BOARD,
      contentMarkdown: 'Covers #CARD-777 deployment.',
    });
    boardAPageId = boardAPage.id;

    const restricted = await createWikiPage(ownerId, workspaceId, {
      title: 'Secret Compensation Doc',
      visibility: WikiVisibility.RESTRICTED,
      allowedFunctionalRoles: ['QA_TESTER'],
    });
    restrictedPageId = restricted.id;

    // Create real refresh token rows for JWT auth checks on /api/v1/jobs
    const [rtOwner, rtA, rtB] = await Promise.all([
      prisma.refreshToken.create({
        data: {
          userId: ownerId,
          tokenHash: `rt-owner-${suffix}`,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
      prisma.refreshToken.create({
        data: {
          userId: memberAId,
          tokenHash: `rt-a-${suffix}`,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
      prisma.refreshToken.create({
        data: {
          userId: memberBId,
          tokenHash: `rt-b-${suffix}`,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      }),
    ]);

    ownerToken = await signAccessToken(ownerId, rtOwner.id);
    memberAToken = await signAccessToken(memberAId, rtA.id);
    memberBToken = await signAccessToken(memberBId, rtB.id);

    const app = express();
    app.use(express.json());
    app.use('/api/v1', jobsRouter);
    app.use(errorMiddleware);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await closeQueues();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (workspaceId) {
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
    const userIds = [ownerId, memberAId, memberBId].filter(Boolean);
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('computes permission-aware RAG scope and filters unauthorized citations', async () => {
    const ownerScope = await buildUserRagScope(ownerId, workspaceId);
    assert.equal(ownerScope.isWorkspaceOwner, true);
    assert.equal(ownerScope.accessibleBoardIds.length, 2);
    assert.ok(ownerScope.accessibleWikiPageIds.includes(boardAPageId));
    assert.ok(ownerScope.accessibleWikiPageIds.includes(restrictedPageId));

    const memberAScope = await buildUserRagScope(memberAId, workspaceId);
    assert.equal(memberAScope.isWorkspaceOwner, false);
    assert.deepEqual(memberAScope.accessibleBoardIds, [boardAId]);
    assert.deepEqual(memberAScope.functionalRoles, ['BE_DEV']);
    assert.ok(memberAScope.accessibleWikiPageIds.includes(wsPageId));
    assert.ok(memberAScope.accessibleWikiPageIds.includes(boardAPageId));
    assert.equal(memberAScope.accessibleWikiPageIds.includes(restrictedPageId), false);

    // Explicitly requesting unauthorized board/page returns 403
    await assert.rejects(
      () => buildUserRagScope(memberAId, workspaceId, { boardId: boardBId }),
      (err: any) => err?.status === 403,
    );
    await assert.rejects(
      () => buildUserRagScope(memberAId, workspaceId, { pageId: restrictedPageId }),
      (err: any) => err?.status === 403,
    );

    // Defense-in-depth citation filter drops unauthorized citations
    const filtered = filterCitationsByScope(
      [
        { type: 'WIKI_PAGE', pageId: wsPageId, title: 'OK' },
        { type: 'WIKI_PAGE', pageId: restrictedPageId, title: 'Secret' },
        { type: 'DOCUMENT', boardId: boardBId, title: 'Board B Doc' },
      ],
      memberAScope,
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.pageId, wsPageId);
  });

  it('generates HITL UPDATE_WIKI_PAGE proposal without auto-overwriting, handles reject/approve/OCC', async () => {
    const originalFetch = globalThis.fetch;
    const originalAiServiceUrl = process.env.AI_SERVICE_URL;
    process.env.AI_SERVICE_URL = 'http://ai.test';
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { current_markdown?: string };
      return new Response(JSON.stringify({
        summary: 'Generated test proposal',
        proposed_markdown: `${body.current_markdown ?? ''}\n\nCARD-777`,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
    const req = await requestAutoWikiUpdate(ownerId, workspaceId, boardAPageId);
    assert.equal(req.status, AsyncJobStatus.QUEUED);

    const diffJob = await processAutoWikiDiffJob({
      jobRunId: req.jobId,
      workspaceId,
      pageId: boardAPageId,
      requestedBy: ownerId,
    });

    // WikiPage MUST NOT be modified automatically before approval
    const beforeApproval = await prisma.wikiPage.findUniqueOrThrow({ where: { id: boardAPageId } });
    assert.equal(beforeApproval.version, 1);

    const proposals = await listWikiPageProposals(memberAId, workspaceId, boardAPageId);
    const createdProposal = proposals.find((p) => p.id === diffJob.proposalId);
    assert.ok(createdProposal);
    assert.equal(createdProposal.actionType, AiActionType.UPDATE_WIKI_PAGE);
    assert.equal(createdProposal.status, AiProposalStatus.PENDING);

    // Approve updates page to v2, writes WikiPageVersion, clears staleness
    await prisma.wikiPage.update({
      where: { id: boardAPageId },
      data: { isPotentiallyStale: true, staleReason: 'Linked card DONE' },
    });

    const approved = await decideWikiProposal(memberAId, workspaceId, createdProposal.id, {
      decision: 'APPROVE',
    });
    assert.equal(approved.proposal.status, AiProposalStatus.APPROVED);
    assert.equal(approved.page?.version, 2);
    assert.equal(approved.page?.isPotentiallyStale, false);
    assert.match(approved.page?.contentMarkdown ?? '', /CARD-777/);

    // Workspace-level page (boardId: null) proposal + REJECT leaves page unchanged
    const wsReq = await requestAutoWikiUpdate(ownerId, workspaceId, wsPageId);
    const wsDiff = await processAutoWikiDiffJob({
      jobRunId: wsReq.jobId,
      workspaceId,
      pageId: wsPageId,
      requestedBy: ownerId,
    });
    const rejected = await decideWikiProposal(ownerId, workspaceId, wsDiff.proposalId, {
      decision: 'REJECT',
    });
    assert.equal(rejected.proposal.status, AiProposalStatus.REJECTED);
    const wsAfterReject = await prisma.wikiPage.findUniqueOrThrow({ where: { id: wsPageId } });
    assert.equal(wsAfterReject.version, 1);

    // Stale baseVersion approval returns 409
    const staleReq = await requestAutoWikiUpdate(ownerId, workspaceId, wsPageId);
    const staleDiff = await processAutoWikiDiffJob({
      jobRunId: staleReq.jobId,
      workspaceId,
      pageId: wsPageId,
      requestedBy: ownerId,
    });
    await updateWikiPage(ownerId, workspaceId, wsPageId, {
      version: 1,
      contentMarkdown: 'Concurrent edit wins.',
    });
    await assert.rejects(
      () =>
        decideWikiProposal(ownerId, workspaceId, staleDiff.proposalId, {
          decision: 'APPROVE',
        }),
      (err: any) => err?.status === 409,
    );
    } finally {
      globalThis.fetch = originalFetch;
      if (originalAiServiceUrl === undefined) delete process.env.AI_SERVICE_URL;
      else process.env.AI_SERVICE_URL = originalAiServiceUrl;
    }
  });

  it('tracks and cancels jobs via top-level /api/v1/jobs with strict RBAC', async () => {
    const job = await prisma.asyncJobRun.create({
      data: {
        workspaceId,
        boardId: boardAId,
        type: 'AUTO_WIKI_DIFF',
        status: AsyncJobStatus.QUEUED,
        progress: 0,
        createdBy: memberAId,
      },
    });

    // Creator can list & view job
    const listRes = await fetch(`${baseUrl}/api/v1/jobs?workspaceId=${workspaceId}`, {
      headers: { Authorization: `Bearer ${memberAToken}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> };
    assert.ok(listBody.data.some((j) => j.id === job.id));

    // Unrelated member B cannot view or cancel Board A job created by member A
    const forbiddenGet = await fetch(`${baseUrl}/api/v1/jobs/${job.id}`, {
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    assert.equal(forbiddenGet.status, 403);

    const forbiddenCancel = await fetch(`${baseUrl}/api/v1/jobs/${job.id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberBToken}` },
    });
    assert.equal(forbiddenCancel.status, 403);

    // Owner or creator can cancel -> CANCELLED; second cancel -> 409
    const cancelRes = await fetch(`${baseUrl}/api/v1/jobs/${job.id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { data: { status: string } };
    assert.equal(cancelBody.data.status, AsyncJobStatus.CANCELLED);

    const secondCancel = await fetch(`${baseUrl}/api/v1/jobs/${job.id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberAToken}` },
    });
    assert.equal(secondCancel.status, 409);
  });
});
