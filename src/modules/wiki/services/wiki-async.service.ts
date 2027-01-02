import {
  AsyncJobStatus,
  ListStatusGroup,
  WikiIndexStatus,
  WikiLinkType,
  WikiVisibility,
  WorkspaceRole,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  enqueueWikiConvert,
  enqueueWikiReindex,
  enqueueWikiStaleCheck,
  type AiBackgroundJobData,
  type WikiConvertJobData,
  type WikiReindexJobData,
  type WikiStaleCheckJobData,
} from '../../../infrastructure/queue/queue.client.js';
import { emitAiJobUpdated, emitWikiIndexUpdated } from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import { slugifyWikiTitle } from '../dto/wiki.schema.js';
import {
  canManageWikiPage,
  canReadWikiPage,
  canWriteWikiPage,
  loadUserWikiContext,
} from './wiki-rbac.service.js';
import { syncWikiLinksInTx } from './wiki.service.js';

export const WIKI_INDEXING_TTL_MS = 10 * 60_000;
export const ASYNC_JOB_RUNNING_TTL_MS = 10 * 60_000;

const SUPPORTED_CONVERT_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

export function safeEnqueueWikiReindex(
  data: WikiReindexJobData,
  options?: { delayMs?: number },
): void {
  void enqueueWikiReindex(data, options).catch((error) => {
    console.warn(
      '[wiki-reindex] Could not enqueue job:',
      error instanceof Error ? error.message : error,
    );
  });
}

export function safeEnqueueWikiStaleCheck(data: WikiStaleCheckJobData): void {
  void enqueueWikiStaleCheck(data).catch((error) => {
    console.warn(
      '[wiki-stale-check] Could not enqueue job:',
      error instanceof Error ? error.message : error,
    );
  });
}

export function safeDeleteWikiIndex(pageId: string): void {
  const baseUrl = process.env.AI_SERVICE_URL?.trim();
  if (!baseUrl) return;
  const key =
    process.env.AI_SERVICE_API_KEY ||
    process.env.INTERNAL_SERVICE_KEY ||
    process.env.AI_INTERNAL_SECRET;
  void fetch(`${baseUrl.replace(/\/+$/, '')}/v1/wiki/pages/${encodeURIComponent(pageId)}`, {
    method: 'DELETE',
    headers: key
      ? process.env.AI_SERVICE_API_KEY
        ? { Authorization: `Bearer ${key}` }
        : { 'X-Internal-Service-Key': key }
      : {},
    signal: AbortSignal.timeout(15_000),
  })
    .then((response) => {
      if (!response.ok && response.status !== 404)
        throw new Error(`AI wiki delete responded with HTTP ${response.status}`);
    })
    .catch((error) =>
      console.warn(
        '[wiki-index] Could not remove deleted page from AI index:',
        error instanceof Error ? error.message : error,
      ),
    );
}

function buildUniqueSlug(base: string, attempt: number): string {
  if (attempt === 0) return base;
  const suffix = `-${attempt + 1}`;
  return `${base.slice(0, Math.max(1, 160 - suffix.length))}${suffix}`;
}

function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.(pdf|docx)$/i, '').trim() || 'Converted Document';
}

function notifyWikiIndex(page: {
  id: string;
  workspaceId: string;
  boardId: string | null;
  indexStatus: WikiIndexStatus;
  chunkCount: number;
  indexError: string | null;
  lastIndexedAt: Date | null;
}) {
  emitWikiIndexUpdated({
    pageId: page.id,
    workspaceId: page.workspaceId,
    boardId: page.boardId,
    indexStatus: page.indexStatus,
    chunkCount: page.chunkCount,
    indexError: page.indexError,
    lastIndexedAt: page.lastIndexedAt ? page.lastIndexedAt.toISOString() : null,
  });
}

function notifyAsyncJob(job: {
  id: string;
  workspaceId: string;
  createdBy: string;
  boardId: string | null;
  type: string;
  status: AsyncJobStatus;
  progress: number;
  targetId: string | null;
  resultJson: unknown;
  error: string | null;
}) {
  emitAiJobUpdated({
    jobId: job.id,
    workspaceId: job.workspaceId,
    createdBy: job.createdBy,
    boardId: job.boardId,
    type: job.type,
    status: job.status,
    progress: job.progress,
    targetId: job.targetId,
    resultJson: job.resultJson,
    error: job.error,
  });
}

export async function processWikiReindexJob(
  data: WikiReindexJobData,
  meta?: { isFinalAttempt?: boolean },
) {
  const existing = await prisma.wikiPage.findFirst({
    where: {
      id: data.pageId,
      workspaceId: data.workspaceId,
      deletedAt: null,
      version: data.version,
    },
  });
  if (!existing) {
    return { skipped: true, reason: 'PAGE_NOT_FOUND_OR_DELETED' };
  }

  const indexingResult = await prisma.wikiPage.updateMany({
    where: { id: existing.id, version: data.version, deletedAt: null },
    data: { indexStatus: WikiIndexStatus.INDEXING, indexError: null },
  });
  if (!indexingResult.count) return { skipped: true, reason: 'PAGE_VERSION_CHANGED' };
  const indexing = await prisma.wikiPage.findUniqueOrThrow({ where: { id: existing.id } });
  notifyWikiIndex(indexing);

  const aiServiceUrl = process.env.AI_SERVICE_URL?.trim();
  let chunkCount: number;
  try {
    if (!aiServiceUrl)
      throw new Error('AI_SERVICE_URL is not configured; wiki indexing cannot complete');
    {
      const response = await fetch(`${aiServiceUrl.replace(/\/+$/, '')}/v1/wiki/index-page`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.AI_SERVICE_API_KEY
            ? { Authorization: `Bearer ${process.env.AI_SERVICE_API_KEY}` }
            : process.env.INTERNAL_SERVICE_KEY
              ? { 'X-Internal-Service-Key': process.env.INTERNAL_SERVICE_KEY }
              : process.env.AI_INTERNAL_SECRET
                ? { 'X-Internal-Secret': process.env.AI_INTERNAL_SECRET }
                : {}),
        },
        body: JSON.stringify({
          page_id: existing.id,
          workspace_id: existing.workspaceId,
          board_id: existing.boardId,
          title: existing.title,
          slug: existing.slug,
          visibility: existing.visibility,
          allowed_user_ids: existing.allowedUserIds,
          allowed_functional_roles: existing.allowedFunctionalRoles,
          created_by: existing.createdBy,
          content_markdown: existing.contentMarkdown,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(`AI wiki ingest responded with HTTP ${response.status}`);
      }
      const payload = (await response.json().catch(() => null)) as {
        chunk_count?: number;
      } | null;
      const reportedCount = payload?.chunk_count;
      if (typeof reportedCount !== 'number' || !Number.isFinite(reportedCount))
        throw new Error('AI wiki index response omitted chunk_count');
      chunkCount = Math.max(0, Math.floor(reportedCount));
    }

    const readyResult = await prisma.wikiPage.updateMany({
      where: { id: existing.id, version: data.version, deletedAt: null },
      data: {
        indexStatus: WikiIndexStatus.READY,
        chunkCount,
        lastIndexedAt: new Date(),
        indexError: null,
      },
    });
    if (!readyResult.count) return { skipped: true, reason: 'PAGE_VERSION_CHANGED' };
    const ready = await prisma.wikiPage.findUniqueOrThrow({ where: { id: existing.id } });
    notifyWikiIndex(ready);
    return { pageId: ready.id, indexStatus: ready.indexStatus, chunkCount: ready.chunkCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Wiki re-indexing failed';
    if (meta?.isFinalAttempt !== false) {
      const failedResult = await prisma.wikiPage.updateMany({
        where: { id: existing.id, version: data.version, deletedAt: null },
        data: {
          indexStatus: WikiIndexStatus.FAILED,
          indexError: message,
        },
      });
      if (failedResult.count)
        notifyWikiIndex(await prisma.wikiPage.findUniqueOrThrow({ where: { id: existing.id } }));
    }
    throw error;
  }
}

export async function processWikiConvertJob(data: WikiConvertJobData) {
  const claimed = await prisma.asyncJobRun.updateMany({
    where: { id: data.jobRunId, status: { in: [AsyncJobStatus.QUEUED, AsyncJobStatus.RUNNING] } },
    data: {
      status: AsyncJobStatus.RUNNING,
      progress: 15,
      startedAt: new Date(),
      error: null,
    },
  });
  if (!claimed.count) return { skipped: true, reason: 'JOB_CANCELLED_OR_TERMINAL' };
  const runningJob = await prisma.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } });
  notifyAsyncJob(runningJob);

  try {
    const document = await prisma.knowledgeDocument.findFirst({
      where: {
        id: data.documentId,
        deletedAt: null,
        board: { workspaceId: data.workspaceId },
        status: 'READY',
      },
      include: {
        chunks: {
          orderBy: { chunkIndex: 'asc' },
          select: { content: true },
        },
      },
    });

    if (!document) {
      throw new Error('Knowledge document not found or deleted');
    }

    const title = stripFileExtension(document.fileName);
    const baseSlug = slugifyWikiTitle(title);
    const extractedBody = document.chunks
      .map((chunk) => chunk.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const contentMarkdown = extractedBody
      ? `# ${title}\n\n${extractedBody}`
      : `# ${title}\n\n*Imported from ${document.fileName}.*`;

    await prisma.asyncJobRun.update({
      where: { id: data.jobRunId },
      data: { progress: 60 },
    });

    const createdPage = await prisma.$transaction(async (tx) => {
      let chosenSlug: string | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        const candidate = buildUniqueSlug(baseSlug, attempt);
        const existing = await tx.wikiPage.findFirst({
          where: {
            workspaceId: data.workspaceId,
            boardId: document.boardId,
            slug: candidate,
            deletedAt: null,
          },
          select: { id: true },
        });
        if (!existing) {
          chosenSlug = candidate;
          break;
        }
      }
      if (!chosenSlug) throw new Error('Unable to allocate a unique Wiki slug');

      const page = await tx.wikiPage.create({
        data: {
          workspaceId: data.workspaceId,
          boardId: document.boardId,
          slug: chosenSlug,
          title,
          contentMarkdown,
          visibility: WikiVisibility.BOARD,
          indexStatus: WikiIndexStatus.QUEUED,
          version: 1,
          createdBy: data.createdBy,
          updatedBy: data.createdBy,
        },
      });

      await tx.wikiPageVersion.create({
        data: {
          pageId: page.id,
          version: 1,
          title: page.title,
          contentMarkdown: page.contentMarkdown,
          editedBy: data.createdBy,
        },
      });

      await syncWikiLinksInTx(tx, {
        sourcePageId: page.id,
        workspaceId: data.workspaceId,
        boardId: page.boardId,
        contentMarkdown: page.contentMarkdown,
      });

      const completedCount = await tx.asyncJobRun.updateMany({
        where: { id: data.jobRunId, status: AsyncJobStatus.RUNNING },
        data: {
          status: AsyncJobStatus.COMPLETED,
          progress: 100,
          resultJson: { pageId: page.id, slug: page.slug, title: page.title },
          completedAt: new Date(),
          error: null,
        },
      });
      if (!completedCount.count) {
        return { cancelled: true as const };
      }
      const completed = await tx.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } });

      return { cancelled: false as const, page, completedJob: completed };
    });
    if (createdPage.cancelled) {
      return { skipped: true, reason: 'JOB_CANCELLED' };
    }
    notifyAsyncJob(createdPage.completedJob);

    safeEnqueueWikiReindex({
      pageId: createdPage.page.id,
      workspaceId: createdPage.page.workspaceId,
      boardId: createdPage.page.boardId,
      version: createdPage.page.version,
    });

    return {
      pageId: createdPage.page.id,
      slug: createdPage.page.slug,
      title: createdPage.page.title,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Document conversion failed';
    const failedCount = await prisma.asyncJobRun.updateMany({
      where: { id: data.jobRunId, status: AsyncJobStatus.RUNNING },
      data: {
        status: AsyncJobStatus.FAILED,
        error: message,
        completedAt: new Date(),
      },
    });
    if (failedCount.count)
      notifyAsyncJob(await prisma.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } }));
    throw error;
  }
}

export async function processWikiStaleCheckJob(data: WikiStaleCheckJobData) {
  const pages = await prisma.wikiPage.findMany({
    where: {
      workspaceId: data.workspaceId,
      deletedAt: null,
      ...(data.boardId ? { boardId: data.boardId } : {}),
      ...(data.cardId
        ? {
            outgoingLinks: {
              some: {
                linkType: WikiLinkType.CARD,
                targetCardId: data.cardId,
              },
            },
          }
        : {}),
    },
    include: {
      outgoingLinks: {
        where: { linkType: { in: [WikiLinkType.CARD, WikiLinkType.GITHUB_PR] } },
        include: {
          targetCard: {
            include: {
              list: { select: { statusGroup: true } },
              gitActivities: {
                select: {
                  activityType: true,
                  externalId: true,
                  prState: true,
                  occurredAt: true,
                  url: true,
                },
              },
            },
          },
        },
      },
    },
  });

  let flaggedCount = 0;

  for (const page of pages) {
    const reasons: string[] = [];

    for (const link of page.outgoingLinks) {
      if (link.linkType !== WikiLinkType.CARD || !link.targetCard || link.targetCard.deletedAt) {
        continue;
      }

      if (
        link.targetCard.list.statusGroup === ListStatusGroup.DONE &&
        link.targetCard.updatedAt > page.updatedAt
      ) {
        reasons.push(`Linked card ${link.targetCard.cardKey} was completed after last edit`);
      }

      for (const git of link.targetCard.gitActivities) {
        const isMerged = git.prState?.toUpperCase() === 'MERGED';
        if (isMerged && git.occurredAt > page.updatedAt) {
          reasons.push(
            `Linked PR #${git.externalId} on ${link.targetCard.cardKey} was merged after last edit`,
          );
        }
      }
    }

    if (reasons.length > 0) {
      await prisma.wikiPage.update({
        where: { id: page.id },
        data: {
          isPotentiallyStale: true,
          staleReason: Array.from(new Set(reasons)).slice(0, 3).join('; '),
        },
      });
      flaggedCount += 1;
    }
  }

  return { checkedCount: pages.length, flaggedCount };
}

export async function processAiBackgroundJob(data: AiBackgroundJobData) {
  const running = await prisma.asyncJobRun.update({
    where: { id: data.jobRunId },
    data: {
      status: AsyncJobStatus.RUNNING,
      progress: 25,
      startedAt: new Date(),
      error: null,
    },
  });
  notifyAsyncJob(running);

  const message = `Unsupported AI background job type: ${data.type}`;
  const failed = await prisma.asyncJobRun.update({
    where: { id: data.jobRunId },
    data: { status: AsyncJobStatus.FAILED, error: message, completedAt: new Date() },
  });
  notifyAsyncJob(failed);
  throw new Error(message);
}

export async function sweepStaleWikiIndexing(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - WIKI_INDEXING_TTL_MS);
  const swept = await prisma.wikiPage.updateMany({
    where: {
      indexStatus: WikiIndexStatus.INDEXING,
      deletedAt: null,
      updatedAt: { lt: staleCutoff },
    },
    data: {
      indexStatus: WikiIndexStatus.FAILED,
      indexError: 'Wiki indexing timed out after 10 minutes',
    },
  });
  return { sweptCount: swept.count };
}

export async function sweepStaleAsyncJobs(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - ASYNC_JOB_RUNNING_TTL_MS);
  const swept = await prisma.asyncJobRun.updateMany({
    where: {
      status: AsyncJobStatus.RUNNING,
      updatedAt: { lt: staleCutoff },
    },
    data: {
      status: AsyncJobStatus.FAILED,
      error: 'Async job timed out after 10 minutes',
      completedAt: now,
    },
  });
  return { sweptCount: swept.count };
}

export async function requestManualWikiReindex(
  userId: string,
  workspaceId: string,
  pageId: string,
) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId, deletedAt: null },
  });
  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

  const updated = await prisma.wikiPage.update({
    where: { id: pageId },
    data: { indexStatus: WikiIndexStatus.QUEUED, indexError: null },
  });
  notifyWikiIndex(updated);

  const jobId = `wiki-reindex-${page.id}-${page.version}`;
  await enqueueWikiReindex(
    { pageId: page.id, workspaceId, boardId: page.boardId, version: page.version },
    { delayMs: 0 },
  );

  return { pageId: page.id, indexStatus: WikiIndexStatus.QUEUED, jobId };
}

export async function requestConvertDocumentToWikiPage(
  userId: string,
  workspaceId: string,
  documentId: string,
) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const document = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, deletedAt: null, board: { workspaceId } },
    select: { id: true, boardId: true, mimeType: true, fileName: true },
  });
  if (!document) throw accessErrors.notFound('Knowledge document');

  if (ctx.wsRole !== WorkspaceRole.OWNER && !ctx.boardMembershipsByBoardId.has(document.boardId)) {
    throw accessErrors.forbidden();
  }

  const isSupported = SUPPORTED_CONVERT_MIME_TYPES.has(document.mimeType.toLowerCase());
  if (!isSupported) {
    throw new AppError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Only PDF and DOCX documents can be converted to Wiki pages',
    );
  }

  const jobRun = await prisma.asyncJobRun.create({
    data: {
      workspaceId,
      boardId: document.boardId,
      type: 'WIKI_CONVERT',
      status: AsyncJobStatus.QUEUED,
      progress: 0,
      targetId: document.id,
      createdBy: userId,
    },
  });
  notifyAsyncJob(jobRun);

  await enqueueWikiConvert({
    jobRunId: jobRun.id,
    workspaceId,
    documentId: document.id,
    createdBy: userId,
  });

  return { jobId: jobRun.id, status: jobRun.status };
}

export async function getAsyncJobRunById(userId: string, workspaceId: string, jobId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const job = await prisma.asyncJobRun.findFirst({
    where: { id: jobId, workspaceId },
  });
  if (!job) throw accessErrors.notFound('Async job');

  if (
    job.boardId &&
    ctx.wsRole !== WorkspaceRole.OWNER &&
    !ctx.boardMembershipsByBoardId.has(job.boardId)
  ) {
    throw accessErrors.forbidden();
  }

  if (ctx.wsRole !== WorkspaceRole.OWNER && job.createdBy !== userId)
    throw accessErrors.forbidden();
  if (job.type === 'AUTO_WIKI_DIFF' && job.targetId) {
    const page = await prisma.wikiPage.findFirst({
      where: { id: job.targetId, workspaceId, deletedAt: null },
    });
    if (!page || !canReadWikiPage(page, ctx)) throw accessErrors.forbidden();
  }

  return job;
}

export async function dismissWikiPageStale(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId, deletedAt: null },
  });
  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

  return prisma.wikiPage.update({
    where: { id: pageId },
    data: { isPotentiallyStale: false, staleReason: null },
  });
}

export async function requestWikiStaleCheck(
  userId: string,
  workspaceId: string,
  boardId?: string | null,
) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  if (boardId) {
    const canManage = canManageWikiPage(
      {
        workspaceId,
        boardId,
        visibility: WikiVisibility.BOARD,
        allowedUserIds: [],
        allowedFunctionalRoles: [],
        createdBy: userId,
      },
      ctx,
    );
    if (!canManage) throw accessErrors.forbidden();
  } else if (ctx.wsRole !== WorkspaceRole.OWNER) {
    throw accessErrors.forbidden();
  }

  const job = await enqueueWikiStaleCheck({ workspaceId, boardId: boardId ?? null });
  return { jobId: String(job.id ?? ''), status: 'QUEUED' as const };
}
