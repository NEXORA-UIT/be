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
  getBoardProposal,
  listBoardProposals,
} from '../src/modules/ai/services/ai-proposal.service.js';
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
        {
          boardId: boardBId,
          userId: memberBId,
          role: BoardRole.MEMBER,
          functionalRole: 'QA_TESTER',
        },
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
      return new Response(
        JSON.stringify({
          summary: 'Generated test proposal',
          proposed_markdown: `${body.current_markdown ?? ''}\n\nCARD-777`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const req = await requestAutoWikiUpdate(ownerId, workspaceId, boardAPageId);
      assert.equal(req.status, AsyncJobStatus.QUEUED);

      // Run against a dedicated AsyncJobRun row (not enqueued to Redis) so a background dev worker cannot race the test
      const localJob = await prisma.asyncJobRun.create({
        data: {
          workspaceId,
          boardId: boardAId,
          type: 'AUTO_WIKI_DIFF',
          status: AsyncJobStatus.QUEUED,
          targetId: boardAPageId,
          createdBy: ownerId,
        },
      });
      const diffJob = await processAutoWikiDiffJob({
        jobRunId: localJob.id,
        workspaceId,
        pageId: boardAPageId,
        requestedBy: ownerId,
      });

      // WikiPage MUST NOT be modified automatically before approval
      const beforeApproval = await prisma.wikiPage.findUniqueOrThrow({
        where: { id: boardAPageId },
      });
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
      const wsLocalJob = await prisma.asyncJobRun.create({
        data: {
          workspaceId,
          boardId: null,
          type: 'AUTO_WIKI_DIFF',
          status: AsyncJobStatus.QUEUED,
          targetId: wsPageId,
          createdBy: ownerId,
        },
      });
      const wsDiff = await processAutoWikiDiffJob({
        jobRunId: wsLocalJob.id,
        workspaceId,
        pageId: wsPageId,
        requestedBy: ownerId,
      });
      assert.ok(wsDiff.proposalId);
      const rejected = await decideWikiProposal(ownerId, workspaceId, wsDiff.proposalId, {
        decision: 'REJECT',
      });
      assert.equal(rejected.proposal.status, AiProposalStatus.REJECTED);
      const wsAfterReject = await prisma.wikiPage.findUniqueOrThrow({ where: { id: wsPageId } });
      assert.equal(wsAfterReject.version, 1);

      // Stale baseVersion approval returns 409
      const staleLocalJob = await prisma.asyncJobRun.create({
        data: {
          workspaceId,
          boardId: null,
          type: 'AUTO_WIKI_DIFF',
          status: AsyncJobStatus.QUEUED,
          targetId: wsPageId,
          createdBy: ownerId,
        },
      });
      const staleDiff = await processAutoWikiDiffJob({
        jobRunId: staleLocalJob.id,
        workspaceId,
        pageId: wsPageId,
        requestedBy: ownerId,
      });
      assert.ok(staleDiff.proposalId);
      await updateWikiPage(ownerId, workspaceId, wsPageId, {
        version: 1,
        contentMarkdown: 'Concurrent edit wins.',
      });
      await assert.rejects(
        () =>
          decideWikiProposal(ownerId, workspaceId, staleDiff.proposalId!, {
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

  it('blocks board members without RESTRICTED wiki access from seeing UPDATE_WIKI_PAGE proposals via listBoardProposals & getBoardProposal', async () => {
    const restrictedMember = await prisma.user.create({
      data: { email: `wiki-rag-unauth-${suffix}@test.local`, fullName: 'Unauth Board Member' },
    });
    await prisma.workspaceMembership.create({
      data: { workspaceId, userId: restrictedMember.id, role: WorkspaceRole.MEMBER },
    });
    await prisma.boardMembership.create({
      data: {
        boardId: boardAId,
        userId: restrictedMember.id,
        role: BoardRole.MEMBER,
        functionalRole: 'QA_TESTER',
      },
    });

    const restrictedPage = await createWikiPage(ownerId, workspaceId, {
      title: `Secret Exec Spec ${suffix}`,
      boardId: boardAId,
      visibility: WikiVisibility.RESTRICTED,
      allowedUserIds: [memberAId],
      contentMarkdown: 'Top-secret roadmap.',
    });

    const proposal = await prisma.aiProposal.create({
      data: {
        workspaceId,
        boardId: boardAId,
        requestedBy: memberAId,
        actionType: AiActionType.UPDATE_WIKI_PAGE,
        status: AiProposalStatus.PENDING,
        summary: `Update Wiki Page: ${restrictedPage.title}`,
        reason: 'Confidential diff summary',
        payloadJson: {
          pageId: restrictedPage.id,
          workspaceId,
          baseVersion: restrictedPage.version,
          title: restrictedPage.title,
          previousContentMarkdown: 'Top-secret roadmap.',
          proposedContentMarkdown: 'Top-secret roadmap v2.',
          diffSummary: 'Confidential diff',
          linkedCardKeys: [],
          linkedPrUrls: [],
        },
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });

    try {
      // Authorized member A on the same board CAN see the proposal
      const allowedList = await listBoardProposals(memberAId, boardAId);
      assert.ok(allowedList.some((p) => p.id === proposal.id));
      const allowedOne = await getBoardProposal(memberAId, boardAId, proposal.id);
      assert.equal(allowedOne.id, proposal.id);

      // Unauthorized member on the SAME board MUST NOT see it in list OR get
      const deniedList = await listBoardProposals(restrictedMember.id, boardAId);
      assert.equal(
        deniedList.some((p) => p.id === proposal.id),
        false,
        'RESTRICTED wiki proposal must be filtered out of listBoardProposals',
      );
      await assert.rejects(
        () => getBoardProposal(restrictedMember.id, boardAId, proposal.id),
        (err: any) => err?.status === 403,
      );
    } finally {
      await prisma.aiProposal.deleteMany({ where: { id: proposal.id } });
      await prisma.boardMembership.deleteMany({
        where: { boardId: boardAId, userId: restrictedMember.id },
      });
      await prisma.workspaceMembership.deleteMany({
        where: { workspaceId, userId: restrictedMember.id },
      });
      await prisma.user.deleteMany({ where: { id: restrictedMember.id } });
    }
  });

  it('caps processAutoWikiDiffJob request payload (max 50 cards/PRs, 200k markdown) and exits cleanly if cancelled', async () => {
    const bigPage = await createWikiPage(ownerId, workspaceId, {
      title: `Cap Test Page ${suffix}`,
      boardId: boardAId,
      visibility: WikiVisibility.BOARD,
      contentMarkdown: 'x'.repeat(210_000),
    });
    const prUrls = Array.from(
      { length: 60 },
      (_, i) => `https://github.com/org/repo/pull/${i + 1}`,
    );
    await prisma.wikiLink.createMany({
      data: prUrls.map((url) => ({
        sourcePageId: bigPage.id,
        targetPrUrl: url,
        linkType: 'GITHUB_PR',
      })),
    });

    const job = await prisma.asyncJobRun.create({
      data: {
        workspaceId,
        boardId: boardAId,
        type: 'AUTO_WIKI_DIFF',
        status: AsyncJobStatus.QUEUED,
        targetId: bigPage.id,
        createdBy: ownerId,
      },
    });

    const prevUrl = process.env.AI_SERVICE_URL;
    const origFetch = globalThis.fetch;
    let capturedBody: { current_markdown?: string; merged_prs?: unknown[] } | undefined;
    process.env.AI_SERVICE_URL = 'http://ai-mock.local';
    globalThis.fetch = (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as {
        current_markdown?: string;
        merged_prs?: unknown[];
      };
      // Simulate concurrent cancel before tx commit
      await prisma.asyncJobRun.update({
        where: { id: job.id },
        data: { status: AsyncJobStatus.CANCELLED },
      });
      return new Response(
        JSON.stringify({ summary: 'Update', proposed_markdown: 'Updated markdown' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const res = await processAutoWikiDiffJob({
        jobRunId: job.id,
        workspaceId,
        pageId: bigPage.id,
        requestedBy: ownerId,
      });
      assert.equal(capturedBody?.current_markdown?.length, 200_000);
      assert.equal(capturedBody?.merged_prs?.length, 50);
      assert.deepEqual(res, { skipped: true, reason: 'JOB_CANCELLED' });
    } finally {
      globalThis.fetch = origFetch;
      if (prevUrl !== undefined) process.env.AI_SERVICE_URL = prevUrl;
      else delete process.env.AI_SERVICE_URL;
    }
  });
});
