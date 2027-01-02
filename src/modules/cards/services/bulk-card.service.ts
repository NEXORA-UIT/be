import { emitBoardChange, emitUserChange } from '../../../infrastructure/realtime/events.js';
import { requireBoardWriteAccessInTransaction } from '../../../shared/authorization/access-transaction.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { nextMonotonicTimestamp } from '../../../shared/utils/timestamp.js';
import { runBoardTransaction } from '../../boards/services/board-transaction.service.js';
import { assertCardCanEnterDone } from '../../planning/dependencies/dependency.service.js';
import { requireBoardAssignee } from '../child-resources/service.js';
import type { BulkUpdateCardsDto } from '../dto/card.schema.js';
import { findCardById, findCardList, writeActivity } from '../repository/card.repository.js';
import { nextCardPosition } from './card.service.js';

const CARD_CONFLICT = 'CARD_CONFLICT';

const CHANGE_BY_ACTION: Record<BulkUpdateCardsDto['action'], string> = {
  MOVE: 'CARD_MOVED',
  PRIORITY: 'CARD_UPDATED',
  ASSIGN: 'CARD_ASSIGNED',
  UNASSIGN: 'CARD_UNASSIGNED',
  ARCHIVE: 'CARD_ARCHIVED',
};

export interface BulkCardSucceededItem {
  cardId: string;
  updatedAt: string;
  skipped?: boolean;
}

export interface BulkCardFailedItem {
  cardId: string;
  code: string;
  message: string;
}

export interface BulkUpdateCardsResult {
  action: BulkUpdateCardsDto['action'];
  succeeded: BulkCardSucceededItem[];
  failed: BulkCardFailedItem[];
}

function conflict(code: string, message: string) {
  return new AppError(409, code, message);
}

export async function bulkUpdateCards(
  userId: string,
  boardId: string,
  input: BulkUpdateCardsDto,
): Promise<BulkUpdateCardsResult> {
  const normalizedBoardId = boardId.toLowerCase();
  const normalizedActorId = userId.toLowerCase();

  // Pre-flight board write access & action-level target checks (fail fast before looping).
  await runBoardTransaction(async (transaction) => {
    await requireBoardWriteAccessInTransaction(transaction, normalizedActorId, normalizedBoardId);
    if (input.action === 'MOVE') {
      const normalizedTargetListId = input.targetListId.toLowerCase();
      const destination = await findCardList(transaction, normalizedTargetListId);
      if (!destination || destination.boardId.toLowerCase() !== normalizedBoardId) {
        throw accessErrors.notFound('List');
      }
      if (destination.archivedAt) throw accessErrors.archived();
    } else if (input.action === 'ASSIGN') {
      await requireBoardAssignee(transaction, input.userId.toLowerCase(), normalizedBoardId);
    }
  });

  const succeeded: BulkCardSucceededItem[] = [];
  const failed: BulkCardFailedItem[] = [];
  let createdNotification = false;

  // Sequential per-card transactions preserve ordering and avoid self-inflicted P2034 contention.
  for (const item of input.items) {
    const normalizedCardId = item.cardId.toLowerCase();
    try {
      const outcome = await runBoardTransaction(async (transaction) => {
        await requireBoardWriteAccessInTransaction(
          transaction,
          normalizedActorId,
          normalizedBoardId,
        );
        const card = await findCardById(transaction, normalizedCardId, normalizedBoardId);
        if (!card) throw accessErrors.notFound('Card');

        if (input.action === 'ARCHIVE') {
          if (card.archivedAt) throw conflict('CARD_ALREADY_ARCHIVED', 'Card đã được archive');
          if (card.list.archivedAt) throw accessErrors.archived();
        } else if (card.archivedAt || card.list.archivedAt) {
          throw accessErrors.archived();
        }

        if (card.updatedAt.getTime() !== item.updatedAt.getTime()) {
          throw conflict(CARD_CONFLICT, 'Card đã được cập nhật; hãy tải lại dữ liệu');
        }

        if (input.action === 'MOVE') {
          const normalizedTargetListId = input.targetListId.toLowerCase();
          if (card.listId.toLowerCase() === normalizedTargetListId) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          const destination = await findCardList(transaction, normalizedTargetListId);
          if (!destination || destination.boardId.toLowerCase() !== normalizedBoardId) {
            throw accessErrors.notFound('List');
          }
          if (destination.archivedAt) throw accessErrors.archived();
          if (destination.statusGroup === 'DONE' && card.list.statusGroup !== 'DONE') {
            await assertCardCanEnterDone(transaction, card.id);
          }
          const position = await nextCardPosition(transaction, normalizedTargetListId);
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({
            where: { id: card.id },
            data: { listId: normalizedTargetListId, position, updatedAt },
          });
          await writeActivity(transaction, {
            boardId: normalizedBoardId,
            cardId: card.id,
            actorId: normalizedActorId,
            action: 'CARD_MOVED',
            details: { fromListId: card.listId, toListId: normalizedTargetListId, bulk: true },
          });
          return { cardId: card.id, updatedAt: updatedAt.toISOString() };
        }

        if (input.action === 'PRIORITY') {
          if (card.priority === input.priority) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({
            where: { id: card.id },
            data: { priority: input.priority, updatedAt },
          });
          await writeActivity(transaction, {
            boardId: normalizedBoardId,
            cardId: card.id,
            actorId: normalizedActorId,
            action: 'CARD_UPDATED',
            details: { fields: ['priority'], bulk: true },
          });
          return { cardId: card.id, updatedAt: updatedAt.toISOString() };
        }

        if (input.action === 'ASSIGN') {
          const normalizedTargetUserId = input.userId.toLowerCase();
          await requireBoardAssignee(transaction, normalizedTargetUserId, normalizedBoardId);
          const existing = await transaction.cardAssignment.findUnique({
            where: { cardId_userId: { cardId: card.id, userId: normalizedTargetUserId } },
          });
          if (existing) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          await transaction.cardAssignment.create({
            data: { cardId: card.id, userId: normalizedTargetUserId },
          });
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({ where: { id: card.id }, data: { updatedAt } });
          await writeActivity(transaction, {
            boardId: normalizedBoardId,
            cardId: card.id,
            actorId: normalizedActorId,
            action: 'CARD_ASSIGNED',
            details: { userId: normalizedTargetUserId, bulk: true },
          });
          let notified = false;
          if (normalizedTargetUserId !== normalizedActorId) {
            await transaction.notification.create({
              data: {
                userId: normalizedTargetUserId,
                actorId: normalizedActorId,
                boardId: normalizedBoardId,
                cardId: card.id,
                type: 'CARD_ASSIGNED',
                message: `You were assigned to ${card.cardKey}`,
              },
            });
            notified = true;
          }
          return { cardId: card.id, updatedAt: updatedAt.toISOString(), notified };
        }

        if (input.action === 'UNASSIGN') {
          const normalizedTargetUserId = input.userId.toLowerCase();
          const removed = await transaction.cardAssignment.deleteMany({
            where: { cardId: card.id, userId: normalizedTargetUserId },
          });
          if (removed.count === 0) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({ where: { id: card.id }, data: { updatedAt } });
          await writeActivity(transaction, {
            boardId: normalizedBoardId,
            cardId: card.id,
            actorId: normalizedActorId,
            action: 'CARD_UNASSIGNED',
            details: { userId: normalizedTargetUserId, bulk: true },
          });
          return { cardId: card.id, updatedAt: updatedAt.toISOString() };
        }

        // ARCHIVE
        const updatedAt = nextMonotonicTimestamp(card.updatedAt);
        await transaction.card.update({
          where: { id: card.id },
          data: { archivedAt: new Date(), updatedAt },
        });
        await writeActivity(transaction, {
          boardId: normalizedBoardId,
          cardId: card.id,
          actorId: normalizedActorId,
          action: 'CARD_ARCHIVED',
          details: { bulk: true },
        });
        return { cardId: card.id, updatedAt: updatedAt.toISOString() };
      });

      if ('notified' in outcome && outcome.notified) {
        createdNotification = true;
      }
      succeeded.push({
        cardId: outcome.cardId,
        updatedAt: outcome.updatedAt,
        ...(outcome.skipped ? { skipped: true } : {}),
      });
    } catch (error) {
      if (error instanceof AppError) {
        failed.push({ cardId: normalizedCardId, code: error.code, message: error.message });
      } else {
        console.error('[bulkUpdateCards] unexpected error', {
          boardId: normalizedBoardId,
          cardId: normalizedCardId,
          action: input.action,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          ...(typeof error === 'object' && error !== null && 'code' in error
            ? { errorCode: String((error as { code?: unknown }).code) }
            : {}),
        });
        failed.push({
          cardId: normalizedCardId,
          code: 'INTERNAL_ERROR',
          message: 'Không thể cập nhật Card',
        });
      }
    }
  }

  if (succeeded.some((entry) => !entry.skipped)) {
    try {
      await emitBoardChange(normalizedBoardId, CHANGE_BY_ACTION[input.action]);
    } catch (error) {
      console.error('[bulkUpdateCards] failed to emit board change', {
        boardId: normalizedBoardId,
        action: input.action,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  if (
    input.action === 'ASSIGN' &&
    createdNotification &&
    input.userId.toLowerCase() !== normalizedActorId
  ) {
    try {
      emitUserChange(input.userId.toLowerCase(), 'notifications');
    } catch (error) {
      console.error('[bulkUpdateCards] failed to emit user notification', {
        boardId: normalizedBoardId,
        userId: input.userId.toLowerCase(),
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  return { action: input.action, succeeded, failed };
}
