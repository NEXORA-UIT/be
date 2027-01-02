import {
  AiActionType,
  AiProposalStatus,
  CardPriority,
  ListStatusGroup,
  Prisma,
} from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  emitAiProposalUpdated,
  emitBoardChange,
  emitUserChange,
} from '../../../infrastructure/realtime/events.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
  requireWorkspaceAccess,
} from '../../../shared/authorization/access.service.js';
import {
  canReadWikiPage,
  canWriteWikiPage,
  loadUserWikiContext,
} from '../../wiki/services/wiki-rbac.service.js';
import { syncWikiLinksInTx } from '../../wiki/services/wiki.service.js';
import { safeEnqueueWikiReindex } from '../../wiki/services/wiki-async.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { countTasks, MAX_TASKS_PER_CARD } from '../../cards/child-resources/repository.js';
import { countBoardCards, MAX_CARDS_PER_BOARD } from '../../cards/repository/card.repository.js';
import { canReachCard } from '../../planning/dependencies/dependency.service.js';
import { runBoardTransaction } from '../../boards/services/board-transaction.service.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';

const uuid = z.string().uuid();
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseFlexibleDate(value: string): Date | null {
  const trimmed = value.trim();
  if (DATE_ONLY_RE.test(trimmed)) {
    const d = new Date(`${trimmed}T00:00:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d;
}

const isoDateOpt = z
  .string()
  .trim()
  .refine((val) => parseFlexibleDate(val) !== null, {
    message: 'Must be a valid ISO-8601 date (YYYY-MM-DD) or datetime string',
  })
  .nullable()
  .optional();

const prioritySchema = z.nativeEnum(CardPriority).optional();

const createCardPayloadSchema = z.object({
  listId: uuid.nullable().optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000).nullable().optional(),
  priority: prioritySchema,
  startDate: isoDateOpt,
  dueDate: isoDateOpt,
  suggestedAssigneeIds: z.array(uuid).max(20).optional(),
  assigneeIds: z.array(uuid).max(20).optional(),
});

const createCardsBatchPayloadSchema = z
  .object({
    items: z.array(createCardPayloadSchema).min(1).max(25).optional(),
    cards: z.array(createCardPayloadSchema).min(1).max(25).optional(),
  })
  .refine((val) => Boolean(val.items?.length || val.cards?.length), {
    message: 'Either items or cards must be a non-empty array',
  });

const breakdownTaskItemSchema = z.object({
  clientKey: z.string().trim().max(100).optional(),
  title: z.string().trim().min(1).max(300),
  position: z.number().finite().optional(),
});

const breakdownCardTasksPayloadSchema = z
  .object({
    cardId: uuid,
    items: z.array(breakdownTaskItemSchema).min(1).max(30).optional(),
    tasks: z.array(z.string().trim().min(1).max(300)).min(1).max(30).optional(),
  })
  .refine((val) => Boolean(val.items?.length || val.tasks?.length), {
    message: 'Either items or tasks must be a non-empty array',
  });

const rescheduleCardPayloadSchema = z.object({
  cardId: uuid,
  startDate: isoDateOpt,
  dueDate: isoDateOpt,
});

const reassignCardPayloadSchema = z
  .object({
    cardId: uuid,
    suggestedAssigneeIds: z.array(uuid).max(20).optional(),
    assigneeIds: z.array(uuid).max(20).optional(),
  })
  .refine((val) => val.suggestedAssigneeIds !== undefined || val.assigneeIds !== undefined, {
    message: 'Either suggestedAssigneeIds or assigneeIds is required',
  });

const moveCardPayloadSchema = z.object({
  cardId: uuid,
  targetListId: uuid,
  position: z.number().finite().optional(),
});

const linkDependenciesPayloadSchema = z
  .object({
    cardId: uuid.optional(),
    dependsOnCardIds: z.array(uuid).min(1).max(30).optional(),
    links: z
      .array(
        z.object({
          cardId: uuid,
          dependsOnCardId: uuid,
        }),
      )
      .min(1)
      .max(30)
      .optional(),
  })
  .refine((val) => Boolean((val.cardId && val.dependsOnCardIds?.length) || val.links?.length), {
    message: 'Either { cardId, dependsOnCardIds } or { links } is required',
  });

const updateCardPayloadSchema = z
  .object({
    cardId: uuid,
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(20_000).nullable().optional(),
    priority: prioritySchema,
    labelIds: z.array(uuid).max(50).optional(),
    toggleTaskIds: z.array(uuid).min(1).max(50).optional(),
    expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.description !== undefined ||
      data.priority !== undefined ||
      data.labelIds !== undefined ||
      data.toggleTaskIds !== undefined,
    { message: 'UPDATE_CARD requires at least one change' },
  );

const addCardCommentPayloadSchema = z.object({
  cardId: uuid,
  content: z.string().trim().min(1).max(10_000),
});

const createQuickNotePayloadSchema = z.object({
  content: z.string().trim().min(1).max(20_000),
});

const archiveCardPayloadSchema = z.object({
  cardId: uuid,
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

const updateWikiPagePayloadSchema = z.object({
  pageId: uuid,
  workspaceId: uuid,
  baseVersion: z.number().int().positive(),
  title: z.string().trim().min(1).max(200).optional(),
  proposedContentMarkdown: z.string().max(250_000),
  previousContentMarkdown: z.string().max(250_000).optional(),
  diffSummary: z.string().max(10_000).optional(),
});

export const decideProposalSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  editedPayload: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export type DecideProposalInput = z.infer<typeof decideProposalSchema>;

function parseActionPayload(actionType: AiActionType, raw: unknown) {
  const schemas: Record<AiActionType, z.ZodTypeAny> = {
    [AiActionType.CREATE_CARD]: createCardPayloadSchema,
    [AiActionType.CREATE_CARDS_BATCH]: createCardsBatchPayloadSchema,
    [AiActionType.BREAKDOWN_CARD_TASKS]: breakdownCardTasksPayloadSchema,
    [AiActionType.RESCHEDULE_CARD]: rescheduleCardPayloadSchema,
    [AiActionType.REASSIGN_CARD]: reassignCardPayloadSchema,
    [AiActionType.MOVE_CARD]: moveCardPayloadSchema,
    [AiActionType.LINK_DEPENDENCIES]: linkDependenciesPayloadSchema,
    [AiActionType.UPDATE_CARD]: updateCardPayloadSchema,
    [AiActionType.ADD_CARD_COMMENT]: addCardCommentPayloadSchema,
    [AiActionType.CREATE_QUICK_NOTE]: createQuickNotePayloadSchema,
    [AiActionType.ARCHIVE_CARD]: archiveCardPayloadSchema,
    [AiActionType.UPDATE_WIKI_PAGE]: updateWikiPagePayloadSchema,
  };
  const result = schemas[actionType].safeParse(raw);
  if (!result.success) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Invalid payload for ${actionType}: ${result.error.issues[0]?.message ?? 'validation failed'}`,
      result.error.issues,
    );
  }
  return result.data;
}

function parseTargetSnapshots(
  raw: Prisma.JsonValue | null,
): Array<{ cardId: string; updatedAt: string }> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter(
        (item): item is { cardId: string; updatedAt: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).cardId === 'string' &&
          typeof (item as Record<string, unknown>).updatedAt === 'string',
      )
      .map((item) => ({ cardId: item.cardId, updatedAt: item.updatedAt }));
  }
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => typeof value === 'string')
      .map(([cardId, updatedAt]) => ({ cardId, updatedAt: updatedAt as string }));
  }
  return [];
}

function monotonicUpdatedAt(previousUpdatedAt: Date): Date {
  return new Date(Math.max(Date.now(), previousUpdatedAt.getTime() + 1));
}

async function assertBoardMembers(
  tx: Prisma.TransactionClient,
  boardId: string,
  assigneeIds: string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(assigneeIds)];
  if (!uniqueIds.length) return [];

  const board = await tx.board.findUnique({
    where: { id: boardId },
    select: {
      workspaceId: true,
      memberships: {
        where: { userId: { in: uniqueIds } },
        select: { userId: true },
      },
    },
  });
  const boardMemberIds = new Set(board?.memberships.map((member) => member.userId) ?? []);
  const workspaceMembers = board
    ? await tx.workspaceMembership.findMany({
        where: { workspaceId: board.workspaceId, userId: { in: uniqueIds }, endedAt: null },
        select: { userId: true, role: true },
      })
    : [];
  const allowed = new Set(
    workspaceMembers
      .filter(({ role, userId }) => role === 'OWNER' || boardMemberIds.has(userId))
      .map(({ userId }) => userId),
  );
  const invalid = uniqueIds.filter((uid) => !allowed.has(uid));
  if (invalid.length > 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Assignees must be members of this board: ${invalid.join(', ')}`,
    );
  }

  const users = await tx.user.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, status: true },
  });
  const activeIds = new Set(users.filter((u) => u.status === 'ACTIVE').map((u) => u.id));
  const inactive = uniqueIds.filter((uid) => !activeIds.has(uid));
  if (inactive.length > 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Assignees must be active users: ${inactive.join(', ')}`,
    );
  }
  return uniqueIds;
}

async function resolveTargetListId(
  tx: Prisma.TransactionClient,
  boardId: string,
  requestedListId?: string | null,
): Promise<string> {
  if (requestedListId) {
    const list = await tx.list.findFirst({
      where: { id: requestedListId, boardId, archivedAt: null },
      select: { id: true },
    });
    if (!list) throw new AppError(404, 'NOT_FOUND', 'Target list not found in board');
    return list.id;
  }

  const todoList = await tx.list.findFirst({
    where: { boardId, archivedAt: null, statusGroup: ListStatusGroup.TODO },
    orderBy: { position: 'asc' },
    select: { id: true },
  });
  if (todoList) return todoList.id;

  const fallbackList = await tx.list.findFirst({
    where: { boardId, archivedAt: null },
    orderBy: { position: 'asc' },
    select: { id: true },
  });
  if (!fallbackList) throw new AppError(404, 'NOT_FOUND', 'No active list found in board');
  return fallbackList.id;
}

async function createCardRow(
  tx: Prisma.TransactionClient,
  boardId: string,
  actorId: string,
  input: z.infer<typeof createCardPayloadSchema>,
) {
  const startDate = input.startDate ? parseFlexibleDate(input.startDate) : null;
  const dueDate = input.dueDate ? parseFlexibleDate(input.dueDate) : null;
  if (startDate && dueDate && startDate > dueDate) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Ngày bắt đầu phải trước hoặc bằng hạn chót');
  }

  const cardCount = await countBoardCards(tx, boardId);
  if (cardCount >= MAX_CARDS_PER_BOARD) {
    throw new AppError(409, 'CARD_LIMIT_REACHED', 'Board đã đạt giới hạn 2.000 Card');
  }

  const listId = await resolveTargetListId(tx, boardId, input.listId);
  const rawAssignees = input.suggestedAssigneeIds ?? input.assigneeIds ?? [];
  const validAssignees = await assertBoardMembers(tx, boardId, rawAssignees);

  const board = await tx.board.update({
    where: { id: boardId },
    data: { cardCounter: { increment: 1 } },
    select: { cardCounter: true },
  });
  const last = await tx.card.aggregate({
    where: { listId, deletedAt: null },
    _max: { position: true },
  });
  const cardKey = `CARD-${String(board.cardCounter).padStart(3, '0')}`;
  const card = await tx.card.create({
    data: {
      boardId,
      listId,
      cardKey,
      title: input.title,
      description: input.description ?? null,
      priority: input.priority ?? CardPriority.MEDIUM,
      startDate,
      dueDate,
      position: (last._max.position ?? 0) + 1024,
    },
  });
  const notifyUserIds: string[] = [];
  if (validAssignees.length) {
    await tx.cardAssignment.createMany({
      data: validAssignees.map((uid) => ({ cardId: card.id, userId: uid })),
      skipDuplicates: true,
    });
    for (const uid of validAssignees) {
      if (uid !== actorId) {
        notifyUserIds.push(uid);
      }
    }
    if (notifyUserIds.length > 0) {
      await tx.notification.createMany({
        data: notifyUserIds.map((uid) => ({
          userId: uid,
          actorId,
          boardId,
          cardId: card.id,
          type: 'CARD_ASSIGNED',
          message: `You were assigned to ${card.cardKey}`,
        })),
      });
    }
  }
  return {
    card: { id: card.id, cardKey: card.cardKey, title: card.title, listId },
    notifyUserIds,
  };
}

export async function broadcastAiProposalUpdated(
  boardId: string,
  requestedBy: string,
  payload: {
    proposalId: string;
    status: AiProposalStatus;
    actionType?: string;
    decidedBy?: string;
    conversationId?: string | null;
  },
) {
  const recipients = new Set<string>();
  try {
    const board = await prisma.board.findUnique({
      where: { id: boardId },
      select: {
        workspaceId: true,
        memberships: {
          select: { userId: true, role: true },
        },
      },
    });
    if (board) {
      const activeWorkspaceMembers = await prisma.workspaceMembership.findMany({
        where: { workspaceId: board.workspaceId, endedAt: null },
        select: { userId: true, role: true },
      });
      const activeWsUserIds = new Set(activeWorkspaceMembers.map((m) => m.userId));
      const ownerIds = new Set(
        activeWorkspaceMembers.filter((m) => m.role === 'OWNER').map((o) => o.userId),
      );
      const activeBoardMemberIds = new Set(
        board.memberships.filter((m) => activeWsUserIds.has(m.userId)).map((m) => m.userId),
      );

      for (const m of board.memberships) {
        if (m.role === 'PM' && activeWsUserIds.has(m.userId)) {
          recipients.add(m.userId);
        }
      }
      for (const oid of ownerIds) recipients.add(oid);
      // Only notify requestedBy if they still have active board + workspace membership or ownership
      if (activeBoardMemberIds.has(requestedBy) || ownerIds.has(requestedBy)) {
        recipients.add(requestedBy);
      }
    }
  } catch {
    // Do not leak events to unverified recipients if lookup fails
  }

  for (const recipientId of recipients) {
    emitAiProposalUpdated(recipientId, {
      boardId,
      proposalId: payload.proposalId,
      status: payload.status,
      ...(payload.actionType ? { actionType: payload.actionType } : {}),
      ...(payload.decidedBy ? { decidedBy: payload.decidedBy } : {}),
      ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
    });
  }
}

async function verifyMultiCardOcc(
  tx: Prisma.TransactionClient,
  boardId: string,
  snapshots: Array<{ cardId: string; updatedAt: string }>,
) {
  if (!snapshots.length) return;
  const cards = await tx.card.findMany({
    where: { id: { in: snapshots.map((s) => s.cardId) }, boardId, deletedAt: null },
    select: { id: true, updatedAt: true },
  });
  const byId = new Map(cards.map((c) => [c.id, c.updatedAt.toISOString()]));
  const conflictedCardIds: string[] = [];
  for (const snap of snapshots) {
    const current = byId.get(snap.cardId);
    if (!current || current !== snap.updatedAt) {
      conflictedCardIds.push(snap.cardId);
    }
  }
  if (conflictedCardIds.length > 0) {
    throw new AppError(
      409,
      'OCC_CONFLICT',
      `Card(s) ${conflictedCardIds.join(', ')} have changed since this proposal was generated`,
      { conflictedCardIds },
    );
  }
}

export type ListBoardProposalsOptions = {
  status?: AiProposalStatus;
  conversationId?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
};

function extractWikiPageIdFromProposal(proposal: {
  actionType: AiActionType;
  payloadJson: Prisma.JsonValue;
}): string | null {
  if (proposal.actionType !== AiActionType.UPDATE_WIKI_PAGE) return null;
  if (
    !proposal.payloadJson ||
    typeof proposal.payloadJson !== 'object' ||
    Array.isArray(proposal.payloadJson)
  ) {
    return null;
  }
  const rawPageId = (proposal.payloadJson as Record<string, unknown>).pageId;
  return typeof rawPageId === 'string' && uuid.safeParse(rawPageId).success ? rawPageId : null;
}

export async function listBoardProposals(
  userId: string,
  boardId: string,
  statusOrOptions?: AiProposalStatus | ListBoardProposalsOptions,
) {
  const boardAccess = await requireBoardAccess(userId, boardId);
  const options: ListBoardProposalsOptions =
    typeof statusOrOptions === 'string' ? { status: statusOrOptions } : (statusOrOptions ?? {});
  const take = Math.max(1, Math.min(options.limit ?? 50, 100));
  const proposals = await prisma.aiProposal.findMany({
    where: {
      boardId,
      ...(options.status ? { status: options.status } : {}),
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take,
    ...(options.cursor
      ? { cursor: { id: options.cursor }, skip: 1 }
      : options.offset
        ? { skip: Math.max(0, options.offset) }
        : {}),
  });

  const wikiPageIds = Array.from(
    new Set(
      proposals
        .map((p) => extractWikiPageIdFromProposal(p))
        .filter((id): id is string => id !== null),
    ),
  );
  if (wikiPageIds.length === 0) return proposals;

  const wsAccess = await requireWorkspaceAccess(userId, boardAccess.workspaceId);
  const wikiCtx = await loadUserWikiContext(userId, boardAccess.workspaceId, wsAccess.role);
  const pages = await prisma.wikiPage.findMany({
    where: { id: { in: wikiPageIds }, workspaceId: boardAccess.workspaceId },
    select: {
      id: true,
      workspaceId: true,
      boardId: true,
      visibility: true,
      allowedUserIds: true,
      allowedFunctionalRoles: true,
      createdBy: true,
    },
  });
  const pageById = new Map(pages.map((p) => [p.id, p]));

  return proposals.filter((proposal) => {
    const pageId = extractWikiPageIdFromProposal(proposal);
    if (!pageId) return true;
    const page = pageById.get(pageId);
    if (!page) return false;
    return canReadWikiPage(page, wikiCtx);
  });
}

export async function getBoardProposal(userId: string, boardId: string, proposalId: string) {
  const boardAccess = await requireBoardAccess(userId, boardId);
  const proposal = await prisma.aiProposal.findFirst({
    where: { id: proposalId, boardId },
  });
  if (!proposal) throw accessErrors.notFound('AI Proposal');

  const pageId = extractWikiPageIdFromProposal(proposal);
  if (pageId) {
    const wsAccess = await requireWorkspaceAccess(userId, boardAccess.workspaceId);
    const wikiCtx = await loadUserWikiContext(userId, boardAccess.workspaceId, wsAccess.role);
    const page = await prisma.wikiPage.findFirst({
      where: { id: pageId, workspaceId: boardAccess.workspaceId },
      select: {
        id: true,
        workspaceId: true,
        boardId: true,
        visibility: true,
        allowedUserIds: true,
        allowedFunctionalRoles: true,
        createdBy: true,
      },
    });
    if (!page || !canReadWikiPage(page, wikiCtx)) {
      throw accessErrors.forbidden();
    }
  }
  return proposal;
}

export async function decideProposal(
  userId: string,
  boardId: string,
  proposalId: string,
  input: DecideProposalInput,
) {
  await assertAiEnabled();
  await requireBoardWriteAccess(userId, boardId);

  const existing = await prisma.aiProposal.findFirst({
    where: { id: proposalId, boardId },
  });
  if (!existing) throw accessErrors.notFound('AI Proposal');

  // Fast-path idempotency replay
  if (input.idempotencyKey && existing.idempotencyKey === input.idempotencyKey) {
    return {
      proposal: existing,
      result: existing.decisionResultJson,
      idempotentReplay: true,
    };
  }

  const now = new Date();
  if (existing.status === AiProposalStatus.PENDING && existing.expiresAt <= now) {
    const expClaim = await prisma.aiProposal.updateMany({
      where: {
        id: existing.id,
        boardId,
        status: AiProposalStatus.PENDING,
        expiresAt: { lte: now },
      },
      data: { status: AiProposalStatus.EXPIRED },
    });
    if (expClaim.count > 0) {
      await broadcastAiProposalUpdated(boardId, existing.requestedBy, {
        proposalId: existing.id,
        status: AiProposalStatus.EXPIRED,
        actionType: existing.actionType,
        conversationId: existing.conversationId,
      });
    }
    throw new AppError(410, 'PROPOSAL_EXPIRED', 'This AI proposal has expired (24h TTL exceeded)');
  }

  if (existing.status !== AiProposalStatus.PENDING) {
    throw new AppError(409, 'PROPOSAL_ALREADY_DECIDED', `Proposal is already ${existing.status}`);
  }

  if (input.decision === 'REJECT') {
    const decisionResult = { rejected: true };
    const txOut = await prisma.$transaction(async (tx) => {
      const claim = await tx.aiProposal.updateMany({
        where: {
          id: existing.id,
          boardId,
          status: AiProposalStatus.PENDING,
          expiresAt: { gt: now },
        },
        data: {
          status: AiProposalStatus.REJECTED,
          decidedBy: userId,
          decidedAt: now,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          decisionResultJson: decisionResult,
        },
      });
      if (claim.count === 0) {
        const latest = await tx.aiProposal.findFirst({ where: { id: existing.id, boardId } });
        if (latest && input.idempotencyKey && latest.idempotencyKey === input.idempotencyKey) {
          return { proposal: latest, result: latest.decisionResultJson, idempotentReplay: true };
        }
        if (latest && (latest.status === AiProposalStatus.EXPIRED || latest.expiresAt <= now)) {
          throw new AppError(
            410,
            'PROPOSAL_EXPIRED',
            'This AI proposal has expired (24h TTL exceeded)',
          );
        }
        throw new AppError(
          409,
          'PROPOSAL_ALREADY_DECIDED',
          `Proposal is already ${latest?.status ?? 'DECIDED'}`,
        );
      }

      const saved = await tx.aiProposal.findUniqueOrThrow({ where: { id: existing.id } });
      await tx.activityLog.create({
        data: {
          boardId,
          actorId: userId,
          action: 'AI_PROPOSAL_REJECTED',
          details: { proposalId: existing.id, actionType: existing.actionType },
        },
      });
      return { proposal: saved, result: decisionResult, idempotentReplay: false };
    });

    if (!txOut.idempotentReplay) {
      await broadcastAiProposalUpdated(boardId, existing.requestedBy, {
        proposalId: existing.id,
        status: AiProposalStatus.REJECTED,
        actionType: existing.actionType,
        decidedBy: userId,
        conversationId: existing.conversationId,
      });
    }
    return txOut;
  }

  // APPROVE: validate editedPayload or payloadJson before entering transaction
  const rawPayload = input.editedPayload ?? existing.payloadJson;
  const validated = parseActionPayload(existing.actionType, rawPayload);
  const snapshots = parseTargetSnapshots(existing.targetSnapshotsJson);

  const txOut = await runBoardTransaction(async (tx) => {
    // Atomic claim inside transaction prevents concurrent double-approve races
    const claim = await tx.aiProposal.updateMany({
      where: {
        id: existing.id,
        boardId,
        status: AiProposalStatus.PENDING,
        expiresAt: { gt: now },
      },
      data: {
        status: AiProposalStatus.APPROVED,
        decidedBy: userId,
        decidedAt: now,
        ...(input.editedPayload
          ? { editedPayload: input.editedPayload as Prisma.InputJsonValue }
          : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
    });

    if (claim.count === 0) {
      const latest = await tx.aiProposal.findFirst({ where: { id: existing.id, boardId } });
      if (latest && input.idempotencyKey && latest.idempotencyKey === input.idempotencyKey) {
        return { proposal: latest, result: latest.decisionResultJson, idempotentReplay: true };
      }
      if (latest && (latest.status === AiProposalStatus.EXPIRED || latest.expiresAt <= now)) {
        throw new AppError(
          410,
          'PROPOSAL_EXPIRED',
          'This AI proposal has expired (24h TTL exceeded)',
        );
      }
      throw new AppError(
        409,
        'PROPOSAL_ALREADY_DECIDED',
        `Proposal is already ${latest?.status ?? 'DECIDED'}`,
      );
    }

    if (
      existing.actionType === AiActionType.UPDATE_CARD ||
      existing.actionType === AiActionType.ARCHIVE_CARD
    ) {
      const target = validated as z.infer<typeof archiveCardPayloadSchema>;
      const expected =
        target.expectedUpdatedAt ?? snapshots.find((s) => s.cardId === target.cardId)?.updatedAt;
      if (!expected) throw new AppError(409, 'OCC_CONFLICT', 'A card version is required');
      // Serialize decisions on the same version before reading or toggling any tasks.
      await tx.$queryRaw`SELECT id FROM "Card" WHERE id = ${target.cardId}::uuid AND "boardId" = ${boardId}::uuid FOR UPDATE`;
    }
    await verifyMultiCardOcc(tx, boardId, snapshots);

    let executionResult: Record<string, unknown> = {};
    let logCardId: string | null = null;
    const assignedNotifyUserIds = new Set<string>();

    switch (existing.actionType) {
      case AiActionType.CREATE_CARD: {
        const created = await createCardRow(
          tx,
          boardId,
          userId,
          validated as z.infer<typeof createCardPayloadSchema>,
        );
        for (const uid of created.notifyUserIds) assignedNotifyUserIds.add(uid);
        logCardId = created.card.id;
        executionResult = { card: created.card };
        break;
      }
      case AiActionType.CREATE_CARDS_BATCH: {
        const batch = validated as z.infer<typeof createCardsBatchPayloadSchema>;
        const rows = batch.items ?? batch.cards ?? [];
        const created = [];
        for (const item of rows) {
          const out = await createCardRow(tx, boardId, userId, item);
          for (const uid of out.notifyUserIds) assignedNotifyUserIds.add(uid);
          created.push(out.card);
        }
        executionResult = {
          cards: created,
          createdCount: created.length,
          skippedCount: Math.max(0, rows.length - created.length),
        };
        break;
      }
      case AiActionType.BREAKDOWN_CARD_TASKS: {
        const data = validated as z.infer<typeof breakdownCardTasksPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true, cardKey: true, title: true, updatedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        const normalizedItems = data.items
          ? [...data.items].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
          : (data.tasks ?? []).map((title) => ({ title }));
        const existingTaskCount = await countTasks(tx, card.id);
        if (existingTaskCount + normalizedItems.length > MAX_TASKS_PER_CARD) {
          throw new AppError(409, 'TASK_LIMIT_REACHED', 'Card đạt giới hạn tối đa 50 Tasks');
        }
        const last = await tx.task.aggregate({
          where: { cardId: card.id },
          _max: { position: true },
        });
        let pos = last._max.position ?? 0;

        const createdTasks = [];
        for (const item of normalizedItems) {
          pos += 1024;
          const task = await tx.task.create({
            data: { cardId: card.id, title: item.title, position: pos },
          });
          createdTasks.push({ id: task.id, title: task.title });
        }
        await tx.card.update({
          where: { id: card.id },
          data: { updatedAt: monotonicUpdatedAt(card.updatedAt) },
        });
        logCardId = card.id;
        executionResult = {
          cardId: card.id,
          cardKey: card.cardKey,
          title: card.title,
          tasks: createdTasks,
          createdCount: createdTasks.length,
          skippedCount: Math.max(0, normalizedItems.length - createdTasks.length),
        };
        break;
      }
      case AiActionType.RESCHEDULE_CARD: {
        const data = validated as z.infer<typeof rescheduleCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true, startDate: true, dueDate: true, updatedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        const nextStartDate =
          data.startDate !== undefined
            ? data.startDate
              ? parseFlexibleDate(data.startDate)
              : null
            : card.startDate;
        const nextDueDate =
          data.dueDate !== undefined
            ? data.dueDate
              ? parseFlexibleDate(data.dueDate)
              : null
            : card.dueDate;
        if (nextStartDate && nextDueDate && nextStartDate > nextDueDate) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Ngày bắt đầu phải trước hoặc bằng hạn chót');
        }
        const updatedCard = await tx.card.update({
          where: { id: card.id },
          data: {
            ...(data.startDate !== undefined ? { startDate: nextStartDate } : {}),
            ...(data.dueDate !== undefined ? { dueDate: nextDueDate } : {}),
            updatedAt: monotonicUpdatedAt(card.updatedAt),
          },
          select: { id: true, startDate: true, dueDate: true, updatedAt: true },
        });
        logCardId = card.id;
        executionResult = { card: updatedCard };
        break;
      }
      case AiActionType.REASSIGN_CARD: {
        const data = validated as z.infer<typeof reassignCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true, cardKey: true, updatedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        const rawAssignees = data.suggestedAssigneeIds ?? data.assigneeIds ?? [];
        const validAssignees = await assertBoardMembers(tx, boardId, rawAssignees);

        const existingAssignments = await tx.cardAssignment.findMany({
          where: { cardId: card.id },
          select: { userId: true },
        });
        const existingAssigneeSet = new Set(existingAssignments.map((a) => a.userId));

        await tx.cardAssignment.deleteMany({ where: { cardId: card.id } });
        if (validAssignees.length > 0) {
          await tx.cardAssignment.createMany({
            data: validAssignees.map((uid) => ({ cardId: card.id, userId: uid })),
            skipDuplicates: true,
          });
          const newlyAssigned = validAssignees.filter(
            (uid) => uid !== userId && !existingAssigneeSet.has(uid),
          );
          if (newlyAssigned.length > 0) {
            await tx.notification.createMany({
              data: newlyAssigned.map((uid) => ({
                userId: uid,
                actorId: userId,
                boardId,
                cardId: card.id,
                type: 'CARD_ASSIGNED',
                message: `You were assigned to ${card.cardKey}`,
              })),
            });
            for (const uid of newlyAssigned) assignedNotifyUserIds.add(uid);
          }
        }
        await tx.card.update({
          where: { id: card.id },
          data: { updatedAt: monotonicUpdatedAt(card.updatedAt) },
        });
        logCardId = card.id;
        executionResult = { cardId: card.id, assigneeIds: validAssignees };
        break;
      }
      case AiActionType.MOVE_CARD: {
        const data = validated as z.infer<typeof moveCardPayloadSchema>;
        const [card, targetList] = await Promise.all([
          tx.card.findFirst({
            where: { id: data.cardId, boardId, deletedAt: null },
            select: { id: true, listId: true, updatedAt: true },
          }),
          tx.list.findFirst({
            where: { id: data.targetListId, boardId, archivedAt: null },
            select: { id: true, statusGroup: true },
          }),
        ]);
        if (!card) throw accessErrors.notFound('Card');
        if (!targetList) throw accessErrors.notFound('List');

        if (targetList.statusGroup === ListStatusGroup.DONE) {
          const unmetDeps = await tx.cardDependency.findMany({
            where: {
              cardId: card.id,
              dependsOnCard: {
                deletedAt: null,
                list: { statusGroup: { not: ListStatusGroup.DONE } },
              },
            },
            select: {
              dependsOnCard: {
                select: { id: true, cardKey: true, title: true },
              },
            },
          });
          if (unmetDeps.length > 0) {
            const blockingCards = unmetDeps.map((d) => d.dependsOnCard);
            throw new AppError(
              409,
              'DEPENDENCIES_UNSATISFIED',
              'Cannot move card to DONE while upstream dependencies are incomplete',
              { blockingCards },
            );
          }
        }

        // Serialize concurrent MOVE_CARD operations into the same destination list
        await tx.$executeRaw`SELECT id FROM "List" WHERE id = ${targetList.id}::uuid FOR UPDATE`;

        const existingTargetCards = await tx.card.findMany({
          where: { listId: targetList.id, deletedAt: null, archivedAt: null, id: { not: card.id } },
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
          select: { id: true, position: true },
        });
        const targetIndex =
          data.position !== undefined
            ? Math.max(0, Math.min(Math.trunc(data.position), existingTargetCards.length))
            : existingTargetCards.length;

        const nextUpdatedAt = monotonicUpdatedAt(card.updatedAt);
        let movedPosition: number;
        const firstCard = existingTargetCards[0];
        const lastCard = existingTargetCards[existingTargetCards.length - 1];
        if (!firstCard || !lastCard) {
          movedPosition = 1024;
        } else if (targetIndex === 0) {
          const firstPos = firstCard.position;
          movedPosition = firstPos > 1 ? firstPos / 2 : firstPos - 1024;
        } else if (targetIndex >= existingTargetCards.length) {
          movedPosition = lastCard.position + 1024;
        } else {
          const prevCard = existingTargetCards[targetIndex - 1]!;
          const nextCard = existingTargetCards[targetIndex]!;
          const mid = (prevCard.position + nextCard.position) / 2;
          if (mid > prevCard.position && mid < nextCard.position) {
            movedPosition = mid;
          } else {
            // Precision collapsed: batch-rebalance sibling positions in a SINGLE SQL statement
            // WITHOUT bumping sibling updatedAt so pending proposals referencing siblings never hit 409 OCC_CONFLICT.
            const valueTuples = existingTargetCards.map((sibling, idx) => {
              const slot = idx < targetIndex ? idx + 1 : idx + 2;
              return Prisma.sql`(${sibling.id}::uuid, ${slot * 1024}::double precision)`;
            });
            await tx.$executeRaw`
              UPDATE "Card" AS c
              SET "position" = v.pos
              FROM (VALUES ${Prisma.join(valueTuples)}) AS v(id, pos)
              WHERE c."id" = v.id
            `;
            movedPosition = (targetIndex + 1) * 1024;
          }
        }

        const movedResult = await tx.card.updateMany({
          where: { id: card.id, updatedAt: card.updatedAt, deletedAt: null },
          data: { listId: targetList.id, position: movedPosition, updatedAt: nextUpdatedAt },
        });
        if (movedResult.count !== 1) {
          throw new AppError(
            409,
            'OCC_CONFLICT',
            `Card ${card.id} was modified concurrently during MOVE_CARD`,
          );
        }

        logCardId = card.id;
        executionResult = {
          card: { id: card.id, listId: targetList.id, position: movedPosition },
        };
        break;
      }
      case AiActionType.LINK_DEPENDENCIES: {
        const data = validated as z.infer<typeof linkDependenciesPayloadSchema>;
        const links =
          data.cardId && data.dependsOnCardIds?.length
            ? data.dependsOnCardIds.map((dependsOnCardId) => ({
                cardId: data.cardId!,
                dependsOnCardId,
              }))
            : (data.links ?? []);

        for (const link of links) {
          if (link.cardId === link.dependsOnCardId) {
            throw new AppError(400, 'VALIDATION_ERROR', 'A card cannot depend on itself');
          }
        }
        const ids = [...new Set(links.flatMap((l) => [l.cardId, l.dependsOnCardId]))];
        const count = await tx.card.count({
          where: { id: { in: ids }, boardId, deletedAt: null },
        });
        if (count !== ids.length) {
          throw accessErrors.notFound('Card');
        }
        let linkedCount = 0;
        let skippedCount = 0;
        for (const link of links) {
          const duplicate = await tx.cardDependency.findUnique({
            where: {
              cardId_dependsOnCardId: {
                cardId: link.cardId,
                dependsOnCardId: link.dependsOnCardId,
              },
            },
            select: { id: true },
          });
          if (duplicate) {
            skippedCount += 1;
            continue;
          }
          if (await canReachCard(tx, link.dependsOnCardId, link.cardId)) {
            throw new AppError(409, 'DEPENDENCY_CYCLE', 'Quan hệ này sẽ tạo vòng lặp phụ thuộc', {
              cardId: link.cardId,
              dependsOnCardId: link.dependsOnCardId,
            });
          }
          await tx.cardDependency.create({
            data: { cardId: link.cardId, dependsOnCardId: link.dependsOnCardId },
          });
          await tx.activityLog.create({
            data: {
              boardId,
              cardId: link.cardId,
              actorId: userId,
              action: 'CARD_DEPENDENCY_ADDED',
              details: {
                dependsOnCardId: link.dependsOnCardId,
                proposalId: existing.id,
              },
            },
          });
          linkedCount += 1;
        }
        executionResult = {
          linkedCount,
          skippedCount,
        };
        break;
      }
      case AiActionType.UPDATE_CARD: {
        const data = validated as z.infer<typeof updateCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null, archivedAt: null },
          select: { id: true, cardKey: true, title: true, updatedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        if (
          data.expectedUpdatedAt &&
          card.updatedAt.toISOString() !== new Date(data.expectedUpdatedAt).toISOString()
        ) {
          throw new AppError(
            409,
            'OCC_CONFLICT',
            `Card ${card.id} has changed since this proposal was generated`,
            { conflictedCardIds: [card.id] },
          );
        }

        if (data.labelIds !== undefined) {
          const uniqueLabelIds = [...new Set(data.labelIds)];
          if (uniqueLabelIds.length > 0) {
            const validLabels = await tx.label.count({
              where: { id: { in: uniqueLabelIds }, boardId },
            });
            if (validLabels !== uniqueLabelIds.length) {
              throw new AppError(400, 'VALIDATION_ERROR', 'All labelIds must belong to this board');
            }
          }
          await tx.cardLabel.deleteMany({ where: { cardId: card.id } });
          if (uniqueLabelIds.length > 0) {
            await tx.cardLabel.createMany({
              data: uniqueLabelIds.map((labelId) => ({ cardId: card.id, labelId })),
              skipDuplicates: true,
            });
          }
        }

        const toggledTasks: Array<{ id: string; isCompleted: boolean }> = [];
        if (data.toggleTaskIds?.length) {
          const uniqueTaskIds = [...new Set(data.toggleTaskIds)];
          const tasks = await tx.task.findMany({
            where: { id: { in: uniqueTaskIds }, cardId: card.id },
            select: { id: true, isCompleted: true },
          });
          if (tasks.length !== uniqueTaskIds.length) {
            throw new AppError(404, 'NOT_FOUND', 'One or more tasks not found on this card');
          }
          for (const task of tasks) {
            const updatedTask = await tx.task.update({
              where: { id: task.id },
              data: { isCompleted: !task.isCompleted },
              select: { id: true, isCompleted: true },
            });
            toggledTasks.push(updatedTask);
          }
        }

        const nextUpdatedAt = monotonicUpdatedAt(card.updatedAt);
        const updatedCard = await tx.card.update({
          where: { id: card.id },
          data: {
            ...(data.title !== undefined ? { title: data.title } : {}),
            ...(data.description !== undefined ? { description: data.description } : {}),
            ...(data.priority !== undefined ? { priority: data.priority } : {}),
            updatedAt: nextUpdatedAt,
          },
          select: {
            id: true,
            cardKey: true,
            title: true,
            description: true,
            priority: true,
            updatedAt: true,
          },
        });
        await tx.activityLog.create({
          data: {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_UPDATED',
            details: { proposalId: existing.id },
          },
        });
        logCardId = card.id;
        executionResult = {
          card: updatedCard,
          ...(data.labelIds !== undefined ? { labelIds: [...new Set(data.labelIds)] } : {}),
          ...(toggledTasks.length > 0 ? { toggledTasks } : {}),
        };
        break;
      }
      case AiActionType.ADD_CARD_COMMENT: {
        const data = validated as z.infer<typeof addCardCommentPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null, archivedAt: null },
          select: { id: true, cardKey: true, updatedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');

        const comment = await tx.comment.create({
          data: {
            cardId: card.id,
            userId,
            content: data.content,
            metadata: { createdViaAiProposalId: existing.id },
          },
          select: {
            id: true,
            cardId: true,
            userId: true,
            content: true,
            metadata: true,
            createdAt: true,
          },
        });
        await tx.card.update({
          where: { id: card.id },
          data: { updatedAt: monotonicUpdatedAt(card.updatedAt) },
        });
        await tx.activityLog.create({
          data: {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'COMMENT_ADDED',
            details: { commentId: comment.id, proposalId: existing.id },
          },
        });
        logCardId = card.id;
        executionResult = { comment };
        break;
      }
      case AiActionType.CREATE_QUICK_NOTE: {
        const data = validated as z.infer<typeof createQuickNotePayloadSchema>;
        const note = await tx.quickNote.create({
          data: {
            userId: existing.requestedBy,
            content: data.content,
          },
          select: { id: true, userId: true, content: true, createdAt: true, updatedAt: true },
        });
        executionResult = { quickNote: note, boardId };
        break;
      }
      case AiActionType.ARCHIVE_CARD: {
        const data = validated as z.infer<typeof archiveCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null, archivedAt: null },
          select: { id: true, cardKey: true, updatedAt: true, archivedAt: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        if (
          data.expectedUpdatedAt &&
          card.updatedAt.toISOString() !== new Date(data.expectedUpdatedAt).toISOString()
        ) {
          throw new AppError(
            409,
            'OCC_CONFLICT',
            `Card ${card.id} has changed since this proposal was generated`,
            { conflictedCardIds: [card.id] },
          );
        }
        const archivedCard = await tx.card.update({
          where: { id: card.id },
          data: {
            archivedAt: card.archivedAt ?? now,
            updatedAt: monotonicUpdatedAt(card.updatedAt),
          },
          select: { id: true, cardKey: true, archivedAt: true, updatedAt: true },
        });
        await tx.activityLog.create({
          data: {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_ARCHIVED',
            details: { proposalId: existing.id },
          },
        });
        logCardId = card.id;
        executionResult = { card: archivedCard };
        break;
      }
      case AiActionType.UPDATE_WIKI_PAGE: {
        const p = validated as z.infer<typeof updateWikiPagePayloadSchema>;
        const targetBoard = await tx.board.findUnique({
          where: { id: boardId },
          select: { workspaceId: true },
        });
        if (!targetBoard) throw accessErrors.notFound('Board');
        if (
          p.workspaceId !== targetBoard.workspaceId ||
          (existing.workspaceId && existing.workspaceId !== targetBoard.workspaceId)
        ) {
          throw accessErrors.forbidden();
        }
        const wsAccess = await requireWorkspaceAccess(userId, targetBoard.workspaceId);
        const wikiCtx = await loadUserWikiContext(userId, targetBoard.workspaceId, wsAccess.role);
        const targetPage = await tx.wikiPage.findFirst({
          where: { id: p.pageId, workspaceId: targetBoard.workspaceId, deletedAt: null },
        });
        if (!targetPage) throw accessErrors.notFound('Wiki page');
        if (!canWriteWikiPage(targetPage, wikiCtx)) throw accessErrors.forbidden();

        const nextVersion = p.baseVersion + 1;
        const updateRes = await tx.wikiPage.updateMany({
          where: {
            id: p.pageId,
            workspaceId: targetBoard.workspaceId,
            deletedAt: null,
            version: p.baseVersion,
          },
          data: {
            title: p.title ?? targetPage.title,
            contentMarkdown: p.proposedContentMarkdown,
            version: nextVersion,
            indexStatus: 'QUEUED',
            indexError: null,
            isPotentiallyStale: false,
            staleReason: null,
            updatedBy: userId,
          },
        });
        if (updateRes.count === 0) {
          throw new AppError(
            409,
            'CONFLICT',
            'Wiki page was updated by another session. Please refresh and try again.',
          );
        }
        const updatedPage = await tx.wikiPage.findUniqueOrThrow({ where: { id: p.pageId } });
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
          workspaceId: targetBoard.workspaceId,
          boardId: updatedPage.boardId,
          contentMarkdown: updatedPage.contentMarkdown,
        });
        executionResult = {
          pageId: updatedPage.id,
          workspaceId: updatedPage.workspaceId,
          boardId: updatedPage.boardId,
          version: updatedPage.version,
          title: updatedPage.title,
        };
        break;
      }
    }

    const savedProposal = await tx.aiProposal.update({
      where: { id: existing.id },
      data: {
        decisionResultJson: executionResult as Prisma.InputJsonValue,
      },
    });

    await tx.activityLog.create({
      data: {
        boardId,
        cardId: logCardId,
        actorId: userId,
        action: 'AI_PROPOSAL_APPROVED',
        details: {
          proposalId: existing.id,
          actionType: existing.actionType,
          summary: existing.summary,
        },
      },
    });

    return {
      proposal: savedProposal,
      result: executionResult,
      idempotentReplay: false,
      assignedNotifyUserIds: [...assignedNotifyUserIds],
    };
  });

  if (!txOut.idempotentReplay) {
    if (
      existing.actionType === AiActionType.UPDATE_WIKI_PAGE &&
      txOut.result &&
      typeof txOut.result === 'object' &&
      'pageId' in txOut.result &&
      'workspaceId' in txOut.result &&
      'version' in txOut.result
    ) {
      const r = txOut.result as {
        pageId: string;
        workspaceId: string;
        boardId?: string | null;
        version: number;
      };
      safeEnqueueWikiReindex({
        pageId: r.pageId,
        workspaceId: r.workspaceId,
        boardId: r.boardId ?? null,
        version: r.version,
      });
    }
    await broadcastAiProposalUpdated(boardId, existing.requestedBy, {
      proposalId: existing.id,
      status: AiProposalStatus.APPROVED,
      actionType: existing.actionType,
      decidedBy: userId,
      conversationId: existing.conversationId,
    });
    for (const uid of txOut.assignedNotifyUserIds ?? []) {
      emitUserChange(uid, 'notifications');
    }
    await emitBoardChange(boardId, 'BOARD_CHANGED').catch(() => undefined);
  }

  return {
    proposal: txOut.proposal,
    result: txOut.result,
    idempotentReplay: txOut.idempotentReplay,
  };
}
