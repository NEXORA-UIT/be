import {
  AiActionType,
  AiProposalStatus,
  CardPriority,
  ListStatusGroup,
  Prisma,
} from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { emitAiProposalUpdated, emitBoardChange } from '../../../infrastructure/realtime/events.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
} from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';

const uuid = z.string().uuid();
const isoDateOpt = z.string().datetime().nullable().optional();
const prioritySchema = z.nativeEnum(CardPriority).optional();

const createCardPayloadSchema = z.object({
  listId: uuid,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).nullable().optional(),
  priority: prioritySchema,
  startDate: isoDateOpt,
  dueDate: isoDateOpt,
  assigneeIds: z.array(uuid).max(20).optional(),
});

const createCardsBatchPayloadSchema = z.object({
  cards: z.array(createCardPayloadSchema).min(1).max(25),
});

const breakdownCardTasksPayloadSchema = z.object({
  cardId: uuid,
  tasks: z.array(z.string().trim().min(1).max(300)).min(1).max(30),
});

const rescheduleCardPayloadSchema = z.object({
  cardId: uuid,
  startDate: isoDateOpt,
  dueDate: isoDateOpt,
});

const reassignCardPayloadSchema = z.object({
  cardId: uuid,
  assigneeIds: z.array(uuid).max(20),
});

const moveCardPayloadSchema = z.object({
  cardId: uuid,
  targetListId: uuid,
  position: z.number().finite().optional(),
});

const linkDependenciesPayloadSchema = z.object({
  links: z
    .array(
      z.object({
        cardId: uuid,
        dependsOnCardId: uuid,
      }),
    )
    .min(1)
    .max(30),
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

async function createCardRow(
  tx: Prisma.TransactionClient,
  boardId: string,
  input: z.infer<typeof createCardPayloadSchema>,
) {
  const list = await tx.list.findFirst({
    where: { id: input.listId, boardId, archivedAt: null },
    select: { id: true },
  });
  if (!list) throw new AppError(404, 'NOT_FOUND', 'Target list not found in board');

  const board = await tx.board.update({
    where: { id: boardId },
    data: { cardCounter: { increment: 1 } },
    select: { cardCounter: true },
  });
  const last = await tx.card.aggregate({
    where: { listId: list.id, deletedAt: null },
    _max: { position: true },
  });
  const cardKey = `CARD-${String(board.cardCounter).padStart(3, '0')}`;
  const card = await tx.card.create({
    data: {
      boardId,
      listId: list.id,
      cardKey,
      title: input.title,
      description: input.description ?? null,
      priority: input.priority ?? CardPriority.MEDIUM,
      startDate: input.startDate ? new Date(input.startDate) : null,
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      position: (last._max.position ?? 0) + 1024,
    },
  });
  if (input.assigneeIds?.length) {
    await tx.cardAssignment.createMany({
      data: input.assigneeIds.map((uid) => ({ cardId: card.id, userId: uid })),
      skipDuplicates: true,
    });
  }
  return { id: card.id, cardKey: card.cardKey, title: card.title };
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
  for (const snap of snapshots) {
    const current = byId.get(snap.cardId);
    if (!current || current !== snap.updatedAt) {
      throw new AppError(
        409,
        'OCC_CONFLICT',
        `Card ${snap.cardId} has changed since this proposal was generated`,
      );
    }
  }
}

export async function listBoardProposals(
  userId: string,
  boardId: string,
  status?: AiProposalStatus,
) {
  await requireBoardAccess(userId, boardId);
  return prisma.aiProposal.findMany({
    where: { boardId, ...(status ? { status } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
}

export async function decideProposal(
  userId: string,
  boardId: string,
  proposalId: string,
  input: DecideProposalInput,
) {
  await assertAiEnabled();
  await requireBoardWriteAccess(userId, boardId);

  const proposal = await prisma.aiProposal.findFirst({
    where: { id: proposalId, boardId },
  });
  if (!proposal) throw accessErrors.notFound('AI Proposal');

  // Idempotency retry check
  if (input.idempotencyKey && proposal.idempotencyKey === input.idempotencyKey) {
    return {
      proposal,
      result: proposal.decisionResultJson,
      idempotentReplay: true,
    };
  }

  if (proposal.status !== AiProposalStatus.PENDING) {
    throw new AppError(409, 'PROPOSAL_ALREADY_DECIDED', `Proposal is already ${proposal.status}`);
  }

  const now = new Date();
  if (proposal.expiresAt <= now) {
    const expired = await prisma.aiProposal.update({
      where: { id: proposal.id },
      data: { status: AiProposalStatus.EXPIRED },
    });
    emitAiProposalUpdated(proposal.requestedBy, {
      boardId,
      proposalId: proposal.id,
      status: AiProposalStatus.EXPIRED,
    });
    throw new AppError(410, 'PROPOSAL_EXPIRED', 'This AI proposal has expired (24h TTL exceeded)');
  }

  if (input.decision === 'REJECT') {
    const decisionResult = { rejected: true };
    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.aiProposal.update({
        where: { id: proposal.id },
        data: {
          status: AiProposalStatus.REJECTED,
          decidedBy: userId,
          decidedAt: now,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          decisionResultJson: decisionResult,
        },
      });
      await tx.activityLog.create({
        data: {
          boardId,
          actorId: userId,
          action: 'AI_PROPOSAL_REJECTED',
          details: { proposalId: proposal.id, actionType: proposal.actionType },
        },
      });
      return saved;
    });
    emitAiProposalUpdated(proposal.requestedBy, {
      boardId,
      proposalId: proposal.id,
      status: AiProposalStatus.REJECTED,
    });
    return { proposal: updated, result: decisionResult, idempotentReplay: false };
  }

  // APPROVE: validate editedPayload or payloadJson
  const rawPayload = input.editedPayload ?? proposal.payloadJson;
  const validated = parseActionPayload(proposal.actionType, rawPayload);
  const snapshots = parseTargetSnapshots(proposal.targetSnapshotsJson);

  const { updated, result } = await prisma.$transaction(async (tx) => {
    await verifyMultiCardOcc(tx, boardId, snapshots);

    let executionResult: Record<string, unknown> = {};
    let logCardId: string | null = null;

    switch (proposal.actionType) {
      case AiActionType.CREATE_CARD: {
        const created = await createCardRow(
          tx,
          boardId,
          validated as z.infer<typeof createCardPayloadSchema>,
        );
        logCardId = created.id;
        executionResult = { card: created };
        break;
      }
      case AiActionType.CREATE_CARDS_BATCH: {
        const batch = validated as z.infer<typeof createCardsBatchPayloadSchema>;
        const created = [];
        for (const item of batch.cards) {
          created.push(await createCardRow(tx, boardId, item));
        }
        executionResult = { cards: created };
        break;
      }
      case AiActionType.BREAKDOWN_CARD_TASKS: {
        const data = validated as z.infer<typeof breakdownCardTasksPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        const last = await tx.task.aggregate({
          where: { cardId: card.id },
          _max: { position: true },
        });
        let pos = last._max.position ?? 0;
        const createdTasks = [];
        for (const title of data.tasks) {
          pos += 1024;
          const task = await tx.task.create({
            data: { cardId: card.id, title, position: pos },
          });
          createdTasks.push({ id: task.id, title: task.title });
        }
        logCardId = card.id;
        executionResult = { cardId: card.id, tasks: createdTasks };
        break;
      }
      case AiActionType.RESCHEDULE_CARD: {
        const data = validated as z.infer<typeof rescheduleCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        const updatedCard = await tx.card.update({
          where: { id: card.id },
          data: {
            ...(data.startDate !== undefined
              ? { startDate: data.startDate ? new Date(data.startDate) : null }
              : {}),
            ...(data.dueDate !== undefined
              ? { dueDate: data.dueDate ? new Date(data.dueDate) : null }
              : {}),
          },
          select: { id: true, startDate: true, dueDate: true },
        });
        logCardId = card.id;
        executionResult = { card: updatedCard };
        break;
      }
      case AiActionType.REASSIGN_CARD: {
        const data = validated as z.infer<typeof reassignCardPayloadSchema>;
        const card = await tx.card.findFirst({
          where: { id: data.cardId, boardId, deletedAt: null },
          select: { id: true },
        });
        if (!card) throw accessErrors.notFound('Card');
        await tx.cardAssignment.deleteMany({ where: { cardId: card.id } });
        if (data.assigneeIds.length > 0) {
          await tx.cardAssignment.createMany({
            data: data.assigneeIds.map((uid) => ({ cardId: card.id, userId: uid })),
            skipDuplicates: true,
          });
        }
        logCardId = card.id;
        executionResult = { cardId: card.id, assigneeIds: data.assigneeIds };
        break;
      }
      case AiActionType.MOVE_CARD: {
        const data = validated as z.infer<typeof moveCardPayloadSchema>;
        const [card, targetList] = await Promise.all([
          tx.card.findFirst({
            where: { id: data.cardId, boardId, deletedAt: null },
            select: { id: true },
          }),
          tx.list.findFirst({
            where: { id: data.targetListId, boardId, archivedAt: null },
            select: { id: true, statusGroup: true },
          }),
        ]);
        if (!card) throw accessErrors.notFound('Card');
        if (!targetList) throw accessErrors.notFound('List');

        if (targetList.statusGroup === ListStatusGroup.DONE) {
          const unmet = await tx.cardDependency.count({
            where: {
              cardId: card.id,
              dependsOnCard: {
                deletedAt: null,
                list: { statusGroup: { not: ListStatusGroup.DONE } },
              },
            },
          });
          if (unmet > 0) {
            throw new AppError(
              409,
              'DEPENDENCIES_UNSATISFIED',
              'Cannot move card to DONE while upstream dependencies are incomplete',
            );
          }
        }

        const last = await tx.card.aggregate({
          where: { listId: targetList.id, deletedAt: null },
          _max: { position: true },
        });
        const movedCard = await tx.card.update({
          where: { id: card.id },
          data: {
            listId: targetList.id,
            position: data.position ?? (last._max.position ?? 0) + 1024,
          },
          select: { id: true, listId: true, position: true },
        });
        logCardId = card.id;
        executionResult = { card: movedCard };
        break;
      }
      case AiActionType.LINK_DEPENDENCIES: {
        const data = validated as z.infer<typeof linkDependenciesPayloadSchema>;
        for (const link of data.links) {
          if (link.cardId === link.dependsOnCardId) {
            throw new AppError(400, 'VALIDATION_ERROR', 'A card cannot depend on itself');
          }
        }
        const ids = [...new Set(data.links.flatMap((l) => [l.cardId, l.dependsOnCardId]))];
        const count = await tx.card.count({
          where: { id: { in: ids }, boardId, deletedAt: null },
        });
        if (count !== ids.length) {
          throw accessErrors.notFound('Card');
        }
        await tx.cardDependency.createMany({
          data: data.links.map((l) => ({ cardId: l.cardId, dependsOnCardId: l.dependsOnCardId })),
          skipDuplicates: true,
        });
        executionResult = { linkedCount: data.links.length };
        break;
      }
    }

    const savedProposal = await tx.aiProposal.update({
      where: { id: proposal.id },
      data: {
        status: AiProposalStatus.APPROVED,
        decidedBy: userId,
        decidedAt: now,
        ...(input.editedPayload
          ? { editedPayload: input.editedPayload as Prisma.InputJsonValue }
          : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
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
          proposalId: proposal.id,
          actionType: proposal.actionType,
          summary: proposal.summary,
        },
      },
    });

    return { updated: savedProposal, result: executionResult };
  });

  emitAiProposalUpdated(proposal.requestedBy, {
    boardId,
    proposalId: proposal.id,
    status: AiProposalStatus.APPROVED,
  });
  await emitBoardChange(boardId, 'BOARD_CHANGED').catch(() => undefined);

  return { proposal: updated, result, idempotentReplay: false };
}
