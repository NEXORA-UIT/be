import { Router, type Request, type Response } from 'express';
import { AsyncJobStatus, WorkspaceRole } from '@prisma/client';
import { z } from 'zod';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  getAiBackgroundJobsQueue,
  getWikiConvertQueue,
  getWikiReindexQueue,
  getWikiStaleCheckQueue,
} from '../../../infrastructure/queue/queue.client.js';
import { emitAiJobUpdated } from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import { canReadWikiPage, loadUserWikiContext } from '../../wiki/services/wiki-rbac.service.js';

const uuidSchema = z.string().uuid();
const listJobsQuerySchema = z.object({
  workspaceId: uuidSchema.optional(),
  status: z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const TERMINAL_STATUSES = new Set<AsyncJobStatus>([
  AsyncJobStatus.COMPLETED,
  AsyncJobStatus.FAILED,
  AsyncJobStatus.CANCELLED,
]);

function getAuthUserId(request: Request): string {
  const userId = request.auth?.userId;
  if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  return userId;
}

function parseJobId(raw: unknown): string {
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(400, ERROR_CODE.validation, 'Invalid UUID for jobId');
  }
  return parsed.data;
}

async function tryRemoveBullMqJob(job: { id: string; workspaceId: string; type: string; targetId: string | null }) {
  const candidates: Array<{ queue: ReturnType<typeof getWikiConvertQueue>; id: string }> = [];

  if (job.type === 'WIKI_CONVERT') {
    candidates.push({ queue: getWikiConvertQueue(), id: `wiki-convert-${job.id}` });
  } else if (job.type === 'WIKI_REINDEX' && job.targetId) {
    const jobs = await getWikiReindexQueue().getJobs(['waiting', 'delayed']);
    await Promise.all(jobs.filter((candidate) => candidate.data.pageId === job.targetId).map((candidate) => candidate.remove().catch(() => undefined)));
    return;
  } else if (job.type === 'WIKI_STALE_CHECK') {
    const jobs = await getWikiStaleCheckQueue().getJobs(['waiting', 'delayed']);
    await Promise.all(jobs.filter((candidate) => candidate.data.workspaceId === job.workspaceId && (!job.targetId || candidate.data.cardId === job.targetId || candidate.data.boardId === job.targetId)).map((candidate) => candidate.remove().catch(() => undefined)));
    return;
  } else {
    candidates.push({ queue: getAiBackgroundJobsQueue(), id: `ai-job-${job.id}` });
  }

  await Promise.all(
    candidates.map(async ({ queue, id }) => {
      try {
        const bullJob = await queue.getJob(id);
        if (!bullJob) return;
        const state = await bullJob.getState();
        if (state === 'waiting' || state === 'delayed') {
          await bullJob.remove();
        }
      } catch {
        // Best-effort cancellation in BullMQ
      }
    }),
  );
}

export const jobsRouter = Router();

jobsRouter.get('/jobs', requireAuth, async (request: Request, response: Response) => {
  const userId = getAuthUserId(request);
  const parsed = listJobsQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    throw new AppError(400, ERROR_CODE.validation, 'Invalid query parameters');
  }

  const { workspaceId, status, limit = 25 } = parsed.data;

  if (workspaceId) {
    const access = await requireWorkspaceAccess(userId, workspaceId);
    const isOwner = access.role === WorkspaceRole.OWNER;

    let accessibleBoardIds: string[] = [];
    if (!isOwner) {
      const memberships = await prisma.boardMembership.findMany({
        where: { userId, board: { workspaceId } },
        select: { boardId: true },
      });
      accessibleBoardIds = memberships.map((m) => m.boardId);
    }

    const jobs = await prisma.asyncJobRun.findMany({
      where: {
        workspaceId,
        ...(status ? { status } : {}),
        ...(isOwner
          ? {}
          : {
              OR: [
                { createdBy: userId },
                ...(accessibleBoardIds.length > 0
                  ? [{ boardId: { in: accessibleBoardIds } }]
                  : []),
              ],
            }),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    const ctx = await loadUserWikiContext(userId, workspaceId, access.role);
    const visibleJobs = await Promise.all(jobs.map(async (candidate) => {
      if (candidate.type !== 'AUTO_WIKI_DIFF' || !candidate.targetId || isOwner) return candidate;
      const page = await prisma.wikiPage.findFirst({ where: { id: candidate.targetId, workspaceId, deletedAt: null } });
      return page && canReadWikiPage(page, ctx) ? candidate : null;
    }));
    response.status(200).json({ success: true, data: visibleJobs.filter(Boolean) });
    return;
  }

  const memberships = await prisma.workspaceMembership.findMany({
    where: { userId, endedAt: null },
    select: { workspaceId: true },
  });
  const activeWorkspaceIds = memberships.map((m) => m.workspaceId);

  const jobs =
    activeWorkspaceIds.length === 0
      ? []
      : await prisma.asyncJobRun.findMany({
          where: {
            createdBy: userId,
            workspaceId: { in: activeWorkspaceIds },
            ...(status ? { status } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        });

  response.status(200).json({ success: true, data: jobs });
});

jobsRouter.get('/jobs/:jobId', requireAuth, async (request: Request, response: Response) => {
  const userId = getAuthUserId(request);
  const jobId = parseJobId(request.params.jobId);

  const job = await prisma.asyncJobRun.findUnique({ where: { id: jobId } });
  if (!job) throw accessErrors.notFound('Async job');

  const access = await requireWorkspaceAccess(userId, job.workspaceId);
  const isOwner = access.role === WorkspaceRole.OWNER;
  const isCreator = job.createdBy === userId;

  if (!isOwner && !isCreator) {
    if (!job.boardId) {
      throw accessErrors.forbidden();
    }
    const boardMember = await prisma.boardMembership.findUnique({
      where: { boardId_userId: { boardId: job.boardId, userId } },
      select: { id: true },
    });
    if (!boardMember) throw accessErrors.forbidden();
  }

  if (job.type === 'AUTO_WIKI_DIFF' && job.targetId && !isOwner) {
    const ctx = await loadUserWikiContext(userId, job.workspaceId, access.role);
    const page = await prisma.wikiPage.findFirst({ where: { id: job.targetId, workspaceId: job.workspaceId, deletedAt: null } });
    if (!page || !canReadWikiPage(page, ctx)) throw accessErrors.forbidden();
  }

  response.status(200).json({ success: true, data: job });
});

jobsRouter.post(
  '/jobs/:jobId/cancel',
  requireAuth,
  async (request: Request, response: Response) => {
    const userId = getAuthUserId(request);
    const jobId = parseJobId(request.params.jobId);

    const job = await prisma.asyncJobRun.findUnique({ where: { id: jobId } });
    if (!job) throw accessErrors.notFound('Async job');

    const access = await requireWorkspaceAccess(userId, job.workspaceId);
    const isOwner = access.role === WorkspaceRole.OWNER;
    const isCreator = job.createdBy === userId;
    if (!isOwner && !isCreator) {
      throw accessErrors.forbidden();
    }

    if (TERMINAL_STATUSES.has(job.status)) {
      throw new AppError(409, ERROR_CODE.conflict, `Job is already ${job.status}`);
    }

    await tryRemoveBullMqJob(job);

    const updatedCount = await prisma.asyncJobRun.updateMany({
      where: {
        id: job.id,
        status: { in: [AsyncJobStatus.QUEUED, AsyncJobStatus.RUNNING] },
      },
      data: {
        status: AsyncJobStatus.CANCELLED,
        error: 'Cancelled by user',
        completedAt: new Date(),
      },
    });
    if (updatedCount.count === 0) {
      throw new AppError(409, ERROR_CODE.conflict, 'Job can no longer be cancelled');
    }

    const updated = await prisma.asyncJobRun.findUniqueOrThrow({ where: { id: job.id } });
    emitAiJobUpdated({
      jobId: updated.id,
      workspaceId: updated.workspaceId,
      createdBy: updated.createdBy,
      boardId: updated.boardId,
      type: updated.type,
      status: updated.status,
      progress: updated.progress,
      targetId: updated.targetId,
      resultJson: updated.resultJson,
      error: updated.error,
    });

    response.status(200).json({ success: true, data: updated });
  },
);
