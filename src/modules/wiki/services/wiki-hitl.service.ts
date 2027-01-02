import {
  AiActionType,
  AiProposalStatus,
  AsyncJobStatus,
  ListStatusGroup,
  WikiIndexStatus,
  WikiLinkType,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { enqueueAiBackgroundJob } from '../../../infrastructure/queue/queue.client.js';
import {
  emitAiJobUpdated,
  emitAiProposalUpdated,
} from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import { canReadWikiPage, canWriteWikiPage, loadUserWikiContext } from './wiki-rbac.service.js';
import { syncWikiLinksInTx } from './wiki.service.js';
import { safeEnqueueWikiReindex } from './wiki-async.service.js';

const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

export type AutoWikiDiffPayload = {
  pageId: string;
  workspaceId: string;
  baseVersion: number;
  title: string;
  previousContentMarkdown: string;
  proposedContentMarkdown: string;
  diffSummary: string;
  linkedCardKeys: string[];
  linkedPrUrls: string[];
};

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

export async function requestAutoWikiUpdate(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId, deletedAt: null },
  });
  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

  const jobRun = await prisma.asyncJobRun.create({
    data: {
      workspaceId,
      boardId: page.boardId,
      type: 'AUTO_WIKI_DIFF',
      status: AsyncJobStatus.QUEUED,
      progress: 0,
      targetId: page.id,
      createdBy: userId,
    },
  });
  notifyAsyncJob(jobRun);

  await enqueueAiBackgroundJob({
    jobRunId: jobRun.id,
    workspaceId,
    boardId: page.boardId,
    type: 'AUTO_WIKI_DIFF',
    payload: { pageId: page.id, requestedBy: userId },
  });

  return { jobId: jobRun.id, status: jobRun.status, pageId: page.id };
}

export async function processAutoWikiDiffJob(data: {
  jobRunId: string;
  workspaceId: string;
  pageId: string;
  requestedBy: string;
}) {
  const claimed = await prisma.asyncJobRun.updateMany({
    where: { id: data.jobRunId, status: { in: [AsyncJobStatus.QUEUED, AsyncJobStatus.RUNNING] } },
    data: {
      status: AsyncJobStatus.RUNNING,
      progress: 20,
      startedAt: new Date(),
      error: null,
    },
  });
  if (!claimed.count) return { skipped: true, reason: 'JOB_CANCELLED_OR_TERMINAL' };
  const running = await prisma.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } });
  notifyAsyncJob(running);

  try {
    const page = await prisma.wikiPage.findFirst({
      where: { id: data.pageId, workspaceId: data.workspaceId, deletedAt: null },
      include: {
        outgoingLinks: {
          where: { linkType: { in: [WikiLinkType.CARD, WikiLinkType.GITHUB_PR] } },
          include: {
            targetCard: {
              include: {
                list: { select: { statusGroup: true } },
                gitActivities: {
                  select: { externalId: true, prState: true, title: true, url: true },
                },
              },
            },
          },
        },
      },
    });

    if (!page) {
      throw new Error('Wiki page not found or deleted');
    }

    const doneCards: Array<{ cardKey: string; title: string }> = [];
    const mergedPrs: Array<{ label: string; url: string }> = [];
    const prUrlSet = new Set<string>();

    for (const link of page.outgoingLinks) {
      if (link.linkType === WikiLinkType.CARD && link.targetCard && !link.targetCard.deletedAt) {
        if (link.targetCard.list.statusGroup === ListStatusGroup.DONE) {
          doneCards.push({ cardKey: link.targetCard.cardKey, title: link.targetCard.title });
        }
        for (const git of link.targetCard.gitActivities) {
          if (git.prState?.toUpperCase() === 'MERGED' && !prUrlSet.has(git.url)) {
            prUrlSet.add(git.url);
            mergedPrs.push({ label: `PR #${git.externalId}: ${git.title}`, url: git.url });
          }
        }
      } else if (link.linkType === WikiLinkType.GITHUB_PR && link.targetPrUrl) {
        if (!prUrlSet.has(link.targetPrUrl)) {
          prUrlSet.add(link.targetPrUrl);
          mergedPrs.push({
            label: link.targetPrUrl.replace(/^https:\/\/github\.com\//, ''),
            url: link.targetPrUrl,
          });
        }
      }
    }

    const aiServiceUrl = process.env.AI_SERVICE_URL?.trim();
    if (!aiServiceUrl)
      throw new Error('AI_SERVICE_URL is not configured; Auto-Wiki diff cannot run');
    const serviceKey = process.env.AI_SERVICE_API_KEY?.trim();
    const internalKey =
      process.env.INTERNAL_SERVICE_KEY?.trim() || process.env.AI_INTERNAL_SECRET?.trim();
    const aiResponse = await fetch(`${aiServiceUrl.replace(/\/+$/, '')}/v1/wiki/propose-update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(serviceKey
          ? { Authorization: `Bearer ${serviceKey}` }
          : internalKey
            ? { 'X-Internal-Service-Key': internalKey }
            : {}),
      },
      body: JSON.stringify({
        page_title: page.title,
        current_markdown: page.contentMarkdown.slice(0, 200_000),
        completed_cards: doneCards
          .slice(0, 50)
          .map((card) => ({ key: card.cardKey, title: card.title })),
        merged_prs: mergedPrs
          .filter((pr) => {
            try {
              return new URL(pr.url).protocol === 'https:';
            } catch {
              return false;
            }
          })
          .slice(0, 50)
          .map((pr) => ({ title: pr.label, url: pr.url })),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!aiResponse.ok)
      throw new Error(`AI Wiki proposal service returned HTTP ${aiResponse.status}`);
    const aiPayload = (await aiResponse.json()) as { summary?: string; proposed_markdown?: string };
    if (
      typeof aiPayload.proposed_markdown !== 'string' ||
      aiPayload.proposed_markdown.length > 250_000
    ) {
      throw new Error('AI Wiki proposal service returned an invalid proposed_markdown');
    }
    const proposedContentMarkdown = aiPayload.proposed_markdown;
    const diffSummary = aiPayload.summary?.slice(0, 10_000) || 'Generated Wiki update proposal';

    const payloadJson: AutoWikiDiffPayload = {
      pageId: page.id,
      workspaceId: page.workspaceId,
      baseVersion: page.version,
      title: page.title,
      previousContentMarkdown: page.contentMarkdown,
      proposedContentMarkdown,
      diffSummary,
      linkedCardKeys: doneCards.map((c) => c.cardKey),
      linkedPrUrls: Array.from(prUrlSet),
    };

    const txResult = await prisma.$transaction(async (tx) => {
      const currentJob = await tx.asyncJobRun.findFirst({
        where: { id: data.jobRunId, status: AsyncJobStatus.RUNNING },
      });
      if (!currentJob) return { cancelled: true as const };
      const created = await tx.aiProposal.create({
        data: {
          workspaceId: page.workspaceId,
          boardId: page.boardId,
          requestedBy: data.requestedBy,
          actionType: AiActionType.UPDATE_WIKI_PAGE,
          status: AiProposalStatus.PENDING,
          summary: `Update Wiki Page: ${page.title}`,
          reason: diffSummary,
          payloadJson,
          expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
        },
      });
      const completedCount = await tx.asyncJobRun.updateMany({
        where: { id: data.jobRunId, status: AsyncJobStatus.RUNNING },
        data: {
          status: AsyncJobStatus.COMPLETED,
          progress: 100,
          resultJson: { proposalId: created.id, pageId: page.id, baseVersion: page.version },
          completedAt: new Date(),
          error: null,
        },
      });
      if (!completedCount.count) {
        // Delete the proposal created inside this transaction if the job was concurrently cancelled
        await tx.aiProposal.delete({ where: { id: created.id } });
        return { cancelled: true as const };
      }
      return {
        cancelled: false as const,
        proposal: created,
        completed: await tx.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } }),
      };
    });
    if (txResult.cancelled) {
      return { skipped: true, reason: 'JOB_CANCELLED' };
    }
    notifyAsyncJob(txResult.completed);

    return { proposalId: txResult.proposal.id, pageId: page.id, baseVersion: page.version };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Auto-Wiki diff generation failed';
    const failedCount = await prisma.asyncJobRun.updateMany({
      where: { id: data.jobRunId, status: AsyncJobStatus.RUNNING },
      data: { status: AsyncJobStatus.FAILED, error: message, completedAt: new Date() },
    });
    if (failedCount.count)
      notifyAsyncJob(await prisma.asyncJobRun.findUniqueOrThrow({ where: { id: data.jobRunId } }));
    throw error;
  }
}

export async function listWikiPageProposals(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId, deletedAt: null },
  });
  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canReadWikiPage(page, ctx)) throw accessErrors.forbidden();

  const proposals = await prisma.aiProposal.findMany({
    where: {
      workspaceId,
      actionType: AiActionType.UPDATE_WIKI_PAGE,
      payloadJson: { path: ['pageId'], equals: pageId },
    },
    orderBy: { createdAt: 'desc' },
  });
  return proposals;
}

export async function decideWikiProposal(
  userId: string,
  workspaceId: string,
  proposalId: string,
  input: {
    decision: 'APPROVE' | 'REJECT';
    editedPayload?: {
      title?: string;
      proposedContentMarkdown?: string;
    };
  },
) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const proposal = await prisma.aiProposal.findFirst({
    where: {
      id: proposalId,
      workspaceId,
      actionType: AiActionType.UPDATE_WIKI_PAGE,
    },
  });
  if (!proposal) throw accessErrors.notFound('Wiki proposal');
  if (proposal.expiresAt <= new Date()) {
    await prisma.aiProposal.updateMany({
      where: { id: proposal.id, status: AiProposalStatus.PENDING, expiresAt: { lte: new Date() } },
      data: { status: AiProposalStatus.EXPIRED },
    });
    throw new AppError(410, ERROR_CODE.conflict, 'Proposal has expired');
  }
  if (proposal.status !== AiProposalStatus.PENDING) {
    throw new AppError(409, ERROR_CODE.conflict, `Proposal is already ${proposal.status}`);
  }

  const payload = proposal.payloadJson as AutoWikiDiffPayload;

  if (input.decision === 'REJECT') {
    const page = await prisma.wikiPage.findFirst({
      where: { id: payload.pageId, workspaceId, deletedAt: null },
    });
    if (page && !canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

    const rejectedCount = await prisma.aiProposal.updateMany({
      where: { id: proposal.id, status: AiProposalStatus.PENDING, expiresAt: { gt: new Date() } },
      data: {
        status: AiProposalStatus.REJECTED,
        decidedBy: userId,
        decidedAt: new Date(),
      },
    });
    if (!rejectedCount.count)
      throw new AppError(409, ERROR_CODE.conflict, 'Proposal is no longer pending');
    const rejected = await prisma.aiProposal.findUniqueOrThrow({ where: { id: proposal.id } });
    emitAiProposalUpdated(proposal.requestedBy, {
      boardId: proposal.boardId,
      proposalId: proposal.id,
      status: AiProposalStatus.REJECTED,
      actionType: proposal.actionType,
      decidedBy: userId,
    });
    return { proposal: rejected, page: null };
  }

  const result = await prisma.$transaction(async (tx) => {
    const page = await tx.wikiPage.findFirst({
      where: { id: payload.pageId, workspaceId, deletedAt: null },
    });
    if (!page) throw accessErrors.notFound('Wiki page');
    if (!canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

    const nextVersion = payload.baseVersion + 1;
    const nextTitle = input.editedPayload?.title?.trim() || payload.title || page.title;
    const nextContent =
      input.editedPayload?.proposedContentMarkdown ?? payload.proposedContentMarkdown;

    const updatedResult = await tx.wikiPage.updateMany({
      where: {
        id: page.id,
        workspaceId,
        deletedAt: null,
        version: payload.baseVersion,
      },
      data: {
        title: nextTitle,
        contentMarkdown: nextContent,
        version: nextVersion,
        indexStatus: WikiIndexStatus.QUEUED,
        indexError: null,
        isPotentiallyStale: false,
        staleReason: null,
        updatedBy: userId,
      },
    });
    if (updatedResult.count === 0) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'Wiki page was updated since this proposal was generated. Please regenerate the proposal.',
      );
    }

    const updatedPage = await tx.wikiPage.findUniqueOrThrow({ where: { id: page.id } });

    await tx.wikiPageVersion.create({
      data: {
        pageId: updatedPage.id,
        version: nextVersion,
        title: updatedPage.title,
        contentMarkdown: updatedPage.contentMarkdown,
        editedBy: userId,
      },
    });

    await syncWikiLinksInTx(tx, {
      sourcePageId: updatedPage.id,
      workspaceId,
      boardId: updatedPage.boardId,
      contentMarkdown: updatedPage.contentMarkdown,
    });

    const approvedCount = await tx.aiProposal.updateMany({
      where: { id: proposal.id, status: AiProposalStatus.PENDING, expiresAt: { gt: new Date() } },
      data: {
        status: AiProposalStatus.APPROVED,
        decidedBy: userId,
        decidedAt: new Date(),
        decisionResultJson: {
          pageId: updatedPage.id,
          version: updatedPage.version,
          title: updatedPage.title,
        },
      },
    });
    if (!approvedCount.count)
      throw new AppError(409, ERROR_CODE.conflict, 'Proposal is no longer pending');
    const approvedProposal = await tx.aiProposal.findUniqueOrThrow({ where: { id: proposal.id } });

    return { proposal: approvedProposal, page: updatedPage };
  });

  safeEnqueueWikiReindex({
    pageId: result.page.id,
    workspaceId: result.page.workspaceId,
    boardId: result.page.boardId,
    version: result.page.version,
  });

  emitAiProposalUpdated(result.proposal.requestedBy, {
    boardId: result.proposal.boardId,
    proposalId: result.proposal.id,
    status: AiProposalStatus.APPROVED,
    actionType: result.proposal.actionType,
    decidedBy: userId,
  });

  return result;
}
