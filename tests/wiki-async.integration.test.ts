import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  AsyncJobStatus,
  BoardRole,
  DocumentStatus,
  GitActivityType,
  ListStatusGroup,
  WikiIndexStatus,
  WikiVisibility,
  WorkspaceRole,
} from '@prisma/client';
import { prisma } from '../src/infrastructure/database/prisma.js';
import {
  closeQueues,
  enqueueWikiReindex,
  getWikiReindexQueue,
} from '../src/infrastructure/queue/queue.client.js';
import { emitAiJobUpdated, emitWikiIndexUpdated } from '../src/infrastructure/realtime/events.js';
import {
  dismissWikiPageStale,
  getAsyncJobRunById,
  processWikiConvertJob,
  processWikiReindexJob,
  processWikiStaleCheckJob,
  requestConvertDocumentToWikiPage,
  requestManualWikiReindex,
  sweepStaleAsyncJobs,
  sweepStaleWikiIndexing,
} from '../src/modules/wiki/services/wiki-async.service.js';
import { createWikiPage, updateWikiPage } from '../src/modules/wiki/services/wiki.service.js';

describe('wiki-async integration (real PostgreSQL + Redis)', () => {
  const suffix = randomUUID().slice(0, 8);
  let workspaceId = '';
  let boardId = '';
  let doneListId = '';
  let cardId = '';
  let ownerId = '';
  let outsiderId = '';
  let pdfDocId = '';
  let txtDocId = '';

  before(async () => {
    const [owner, outsider] = await Promise.all([
      prisma.user.create({
        data: { email: `wiki-async-owner-${suffix}@test.local`, fullName: 'Async Owner' },
      }),
      prisma.user.create({
        data: { email: `wiki-async-out-${suffix}@test.local`, fullName: 'Async Outsider' },
      }),
    ]);
    ownerId = owner.id;
    outsiderId = outsider.id;

    const ws = await prisma.workspace.create({
      data: { name: `Wiki Async WS ${suffix}` },
    });
    workspaceId = ws.id;

    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId, userId: ownerId, role: WorkspaceRole.OWNER },
        { workspaceId, userId: outsiderId, role: WorkspaceRole.MEMBER },
      ],
    });

    const board = await prisma.board.create({
      data: { workspaceId, name: 'Async Board' },
    });
    boardId = board.id;

    await prisma.boardMembership.create({
      data: { boardId, userId: ownerId, role: BoardRole.PM },
    });

    const doneList = await prisma.list.create({
      data: { boardId, name: 'Done', statusGroup: ListStatusGroup.DONE, position: 1 },
    });
    doneListId = doneList.id;

    const card = await prisma.card.create({
      data: {
        boardId,
        listId: doneListId,
        cardKey: 'CARD-101',
        title: 'Ship async indexing',
        position: 1,
      },
    });
    cardId = card.id;

    const ghConnection = await prisma.gitHubConnection.create({
      data: {
        boardId,
        repoOwner: 'NEXORA-UIT',
        repoName: `be-${suffix}`,
        repoFullName: `NEXORA-UIT/be-${suffix}`,
        connectedBy: ownerId,
      },
    });

    await prisma.cardGitActivity.create({
      data: {
        connectionId: ghConnection.id,
        cardId,
        activityType: GitActivityType.PULL_REQUEST,
        externalId: '40',
        prState: 'merged',
        title: 'feat(wiki): async indexing',
        url: 'https://github.com/NEXORA-UIT/be/pull/40',
        occurredAt: new Date(Date.now() + 60_000),
      },
    });

    const pdfDoc = await prisma.knowledgeDocument.create({
      data: {
        boardId,
        uploadedBy: ownerId,
        fileName: 'System-Architecture.pdf',
        storageKey: `wiki-async/${suffix}/arch.pdf`,
        mimeType: 'application/pdf',
        fileSize: BigInt(1024),
        checksum: `chk-pdf-${suffix}`,
        status: DocumentStatus.READY,
        chunkCount: 2,
      },
    });
    pdfDocId = pdfDoc.id;

    await prisma.$executeRaw`
      INSERT INTO "document_chunks" ("id", "document_id", "chunk_index", "content", "embedding", "metadata", "created_at")
      VALUES
        (${randomUUID()}::uuid, ${pdfDocId}::uuid, 0, 'Overview section content.', array_fill(0::real, ARRAY[1024])::vector, '{}'::jsonb, NOW()),
        (${randomUUID()}::uuid, ${pdfDocId}::uuid, 1, 'Architecture diagram notes.', array_fill(0::real, ARRAY[1024])::vector, '{}'::jsonb, NOW())
    `;

    const txtDoc = await prisma.knowledgeDocument.create({
      data: {
        boardId,
        uploadedBy: ownerId,
        fileName: 'notes.txt',
        storageKey: `wiki-async/${suffix}/notes.txt`,
        mimeType: 'text/plain',
        fileSize: BigInt(128),
        checksum: `chk-txt-${suffix}`,
        status: DocumentStatus.READY,
      },
    });
    txtDocId = txtDoc.id;
  });

  after(async () => {
    await closeQueues();
    if (workspaceId) {
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
    const userIds = [ownerId, outsiderId].filter(Boolean);
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('safely no-ops realtime emitters when no Socket.IO gateway is attached', () => {
    assert.doesNotThrow(() => {
      emitWikiIndexUpdated({
        pageId: randomUUID(),
        workspaceId,
        boardId,
        indexStatus: 'READY',
        chunkCount: 1,
        indexError: null,
        lastIndexedAt: new Date().toISOString(),
      });
      emitAiJobUpdated({
        jobId: randomUUID(),
        workspaceId,
        boardId,
        type: 'WIKI_CONVERT',
        status: 'COMPLETED',
        progress: 100,
        targetId: pdfDocId,
        resultJson: null,
        error: null,
      });
    });
  });

  it('deduplicates rapid wiki-reindex jobs with 5s delay and enforces RBAC on manual reindex', async () => {
    const page = await createWikiPage(ownerId, workspaceId, {
      title: 'Debounce Test Page',
      boardId,
      visibility: WikiVisibility.BOARD,
      contentMarkdown: 'Initial text for indexing.',
    });

    const queue = getWikiReindexQueue();
    const job1 = await enqueueWikiReindex({
      pageId: page.id,
      workspaceId,
      boardId,
      version: page.version,
    });
    const job2 = await enqueueWikiReindex({
      pageId: page.id,
      workspaceId,
      boardId,
      version: page.version,
    });
    assert.equal(job1.id, `wiki-reindex-${page.id}-${page.version}`);
    assert.equal(job2.id, job1.id);

    const state = await job1.getState();
    assert.ok(state === 'delayed' || state === 'waiting');

    // Manual reindex rejects unauthorized member with 403
    await assert.rejects(
      () => requestManualWikiReindex(outsiderId, workspaceId, page.id),
      (err: any) => err?.status === 403,
    );

    const manual = await requestManualWikiReindex(ownerId, workspaceId, page.id);
    assert.equal(manual.indexStatus, WikiIndexStatus.QUEUED);
    assert.equal(manual.jobId, `wiki-reindex-${page.id}-${page.version}`);

    // Clean up test job from Redis
    const queued = await queue.getJob(manual.jobId);
    await queued?.remove().catch(() => undefined);

    // Run processor directly (AI_SERVICE_URL unset -> fails closed; configured -> READY with reported chunk_count)
    const prevUrl = process.env.AI_SERVICE_URL;
    const origFetch = globalThis.fetch;
    delete process.env.AI_SERVICE_URL;
    try {
      await assert.rejects(
        () =>
          processWikiReindexJob({
            pageId: page.id,
            workspaceId,
            boardId,
            version: page.version,
          }),
        /AI_SERVICE_URL is not configured/,
      );

      process.env.AI_SERVICE_URL = 'http://ai-mock.local';
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ chunk_count: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;
      const result = await processWikiReindexJob({
        pageId: page.id,
        workspaceId,
        boardId,
        version: page.version,
      });
      assert.equal(result.indexStatus, WikiIndexStatus.READY);
      assert.equal(result.chunkCount, 3);
    } finally {
      globalThis.fetch = origFetch;
      if (prevUrl !== undefined) process.env.AI_SERVICE_URL = prevUrl;
      else delete process.env.AI_SERVICE_URL;
    }
  });

  it('converts PDF KnowledgeDocument to editable WikiPage via AsyncJobRun and rejects unsupported MIME', async () => {
    await assert.rejects(
      () => requestConvertDocumentToWikiPage(ownerId, workspaceId, txtDocId),
      (err: any) => err?.status === 415,
    );

    const queued = await requestConvertDocumentToWikiPage(ownerId, workspaceId, pdfDocId);
    assert.equal(queued.status, AsyncJobStatus.QUEUED);

    const converted = await processWikiConvertJob({
      jobRunId: queued.jobId,
      workspaceId,
      documentId: pdfDocId,
      createdBy: ownerId,
    });
    assert.ok(converted.pageId);
    assert.equal(converted.title, 'System-Architecture');

    const jobRun = await getAsyncJobRunById(ownerId, workspaceId, queued.jobId);
    assert.equal(jobRun.status, AsyncJobStatus.COMPLETED);
    assert.equal(jobRun.progress, 100);
    assert.equal((jobRun.resultJson as any)?.pageId, converted.pageId);

    const page = await prisma.wikiPage.findUniqueOrThrow({ where: { id: converted.pageId } });
    assert.match(page.contentMarkdown, /Overview section content/);
    assert.match(page.contentMarkdown, /Architecture diagram notes/);
  });

  it('detects stale docs against DONE cards / merged PRs and clears via dismiss or update', async () => {
    const page = await createWikiPage(ownerId, workspaceId, {
      title: 'API Stale Spec',
      boardId,
      visibility: WikiVisibility.BOARD,
      contentMarkdown: 'Tracks #CARD-101 delivery.',
    });

    // Backdate page.updatedAt so linked DONE card + merged PR are strictly newer
    await prisma.$executeRaw`
      UPDATE "WikiPage" SET "updatedAt" = NOW() - INTERVAL '1 hour' WHERE "id" = ${page.id}::uuid
    `;

    const check = await processWikiStaleCheckJob({ workspaceId, boardId });
    assert.ok(check.flaggedCount >= 1);

    const flagged = await prisma.wikiPage.findUniqueOrThrow({ where: { id: page.id } });
    assert.equal(flagged.isPotentiallyStale, true);
    assert.match(flagged.staleReason ?? '', /CARD-101/);

    const dismissed = await dismissWikiPageStale(ownerId, workspaceId, page.id);
    assert.equal(dismissed.isPotentiallyStale, false);
    assert.equal(dismissed.staleReason, null);

    // Re-flag and verify content update clears staleness
    await prisma.wikiPage.update({
      where: { id: page.id },
      data: { isPotentiallyStale: true, staleReason: 'Old reason' },
    });
    const updated = await updateWikiPage(ownerId, workspaceId, page.id, {
      version: page.version,
      contentMarkdown: 'Updated spec for #CARD-101.',
    });
    assert.equal(updated.isPotentiallyStale, false);
    assert.equal(updated.staleReason, null);
  });

  it('sweeps stuck INDEXING wiki pages and RUNNING async jobs older than 10 minutes', async () => {
    const stuckPage = await createWikiPage(ownerId, workspaceId, {
      title: 'Stuck Indexing Page',
      boardId,
      visibility: WikiVisibility.BOARD,
    });
    const freshPage = await createWikiPage(ownerId, workspaceId, {
      title: 'Fresh Indexing Page',
      boardId,
      visibility: WikiVisibility.BOARD,
    });

    await prisma.wikiPage.updateMany({
      where: { id: { in: [stuckPage.id, freshPage.id] } },
      data: { indexStatus: WikiIndexStatus.INDEXING },
    });
    await prisma.$executeRaw`
      UPDATE "WikiPage" SET "updatedAt" = NOW() - INTERVAL '15 minutes' WHERE "id" = ${stuckPage.id}::uuid
    `;

    const stuckJob = await prisma.asyncJobRun.create({
      data: {
        workspaceId,
        boardId,
        type: 'WIKI_CONVERT',
        status: AsyncJobStatus.RUNNING,
        createdBy: ownerId,
      },
    });
    const freshJob = await prisma.asyncJobRun.create({
      data: {
        workspaceId,
        boardId,
        type: 'WIKI_CONVERT',
        status: AsyncJobStatus.RUNNING,
        createdBy: ownerId,
      },
    });
    await prisma.$executeRaw`
      UPDATE "AsyncJobRun" SET "updatedAt" = NOW() - INTERVAL '15 minutes' WHERE "id" = ${stuckJob.id}::uuid
    `;

    const wikiSweep = await sweepStaleWikiIndexing();
    const jobSweep = await sweepStaleAsyncJobs();
    assert.ok(wikiSweep.sweptCount >= 1);
    assert.ok(jobSweep.sweptCount >= 1);

    const [afterStuckPage, afterFreshPage, afterStuckJob, afterFreshJob] = await Promise.all([
      prisma.wikiPage.findUniqueOrThrow({ where: { id: stuckPage.id } }),
      prisma.wikiPage.findUniqueOrThrow({ where: { id: freshPage.id } }),
      prisma.asyncJobRun.findUniqueOrThrow({ where: { id: stuckJob.id } }),
      prisma.asyncJobRun.findUniqueOrThrow({ where: { id: freshJob.id } }),
    ]);

    assert.equal(afterStuckPage.indexStatus, WikiIndexStatus.FAILED);
    assert.equal(afterFreshPage.indexStatus, WikiIndexStatus.INDEXING);
    assert.equal(afterStuckJob.status, AsyncJobStatus.FAILED);
    assert.equal(afterFreshJob.status, AsyncJobStatus.RUNNING);
  });
});
