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
import { emitAiJobUpdated } from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import {
  canReadWikiPage,
  canWriteWikiPage,
  loadUserWikiContext,
} from './wiki-rbac.service.js';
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
    boardId: job.boardId,
    type: job.type,
    status: job.status,
    progress: job.progress,
    targetId: job.targetId,
    resultJson: job.resultJson,
    error: job.error,
  });
}

export async function requestAutoWikiUpdate(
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
  const running = await prisma.asyncJobRun.update({
    where: { id: data.jobRunId },
    data: {
      status: AsyncJobStatus.RUNNING,
      progress: 20,
      startedAt: new Date(),
      error: null,
    },
  });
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

    const summaryLines: string[] = [];
    if (doneCards.length > 0) {
      summaryLines.push('### Completed Linked Cards');
      for (const card of doneCards) {
        summaryLines.push(`- #${card.cardKey}: ${card.title}`);
      }
    }
    if (mergedPrs.length > 0) {
      summaryLines.push('### Linked Pull Requests');
      for (const pr of mergedPrs) {
        summaryLines.push(`- [${pr.label}](${pr.url})`);
      }
    }

    const proposedContentMarkdown =
      summaryLines.length > 0
        ? `${page.contentMarkdown.trimEnd()}\n\n## Recent Completed Work\n\n${summaryLines.join('\n')}`
        : `${page.contentMarkdown.trimEnd()}\n\n> Reviewed at ${new Date().toISOString()} — no newly completed linked items detected.`;

    const diffSummary =
      summaryLines.length > 0
        ? `Added Recent Completed Work section (${doneCards.length} done card(s), ${mergedPrs.length} PR link(s))`
        : 'Generated review note (no new completed linked cards/PRs found)';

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

    const proposal = await prisma.aiProposal.create({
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

    const completed = await prisma.asyncJobRun.update({
      where: { id: data.jobRunId },
      data: {
        status: AsyncJobStatus.COMPLETED,
        progress: 100,
        resultJson: {
          proposalId: proposal.id,
          pageId: page.id,
          baseVersion: page.version,
        },
        completedAt: new Date(),
        error: null,
      },
    });
    notifyAsyncJob(completed);

    return { proposalId: proposal.id, pageId: page.id, baseVersion: page.version };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Auto-Wiki diff generation failed';
    const failed = await prisma.asyncJobRun.update({
      where: { id: data.jobRunId },
      data: { status: AsyncJobStatus.FAILED, error: message, completedAt: new Date() },
    });
    notifyAsyncJob(failed);
    throw error;
  }
}

export async function listWikiPageProposals(
  userId: string,
  workspaceId: string,
  pageId: string,
) {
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
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  return proposals.filter((proposal) => {
    const payload = proposal.payloadJson as { pageId?: string } | null;
    return payload?.pageId === pageId;
  });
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
  if (proposal.status !== AiProposalStatus.PENDING) {
    throw new AppError(409, ERROR_CODE.conflict, `Proposal is already ${proposal.status}`);
  }

  const payload = proposal.payloadJson as AutoWikiDiffPayload;

  if (input.decision === 'REJECT') {
    const page = await prisma.wikiPage.findFirst({
      where: { id: payload.pageId, workspaceId, deletedAt: null },
    });
    if (page && !canWriteWikiPage(page, ctx)) throw accessErrors.forbidden();

    const rejected = await prisma.aiProposal.update({
      where: { id: proposal.id },
      data: {
        status: AiProposalStatus.REJECTED,
        decidedBy: userId,
        decidedAt: new Date(),
      },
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

    const approvedProposal = await tx.aiProposal.update({
      where: { id: proposal.id },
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

    return { proposal: approvedProposal, page: updatedPage };
  });

  safeEnqueueWikiReindex({
    pageId: result.page.id,
    workspaceId: result.page.workspaceId,
    boardId: result.page.boardId,
  });

  return result;
}
