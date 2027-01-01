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
  // Pre-flight board write access & action-level target checks (fail fast before looping).
  await runBoardTransaction(async (transaction) => {
    await requireBoardWriteAccessInTransaction(transaction, userId, boardId);
    if (input.action === 'MOVE') {
      const destination = await findCardList(transaction, input.targetListId);
      if (!destination || destination.boardId !== boardId) throw accessErrors.notFound('List');
      if (destination.archivedAt) throw accessErrors.archived();
    } else if (input.action === 'ASSIGN') {
      await requireBoardAssignee(transaction, input.userId, boardId);
    }
  });

  const succeeded: BulkCardSucceededItem[] = [];
  const failed: BulkCardFailedItem[] = [];
  let createdNotification = false;

  // Sequential per-card transactions preserve ordering and avoid self-inflicted P2034 contention.
  for (const item of input.items) {
    try {
      const outcome = await runBoardTransaction(async (transaction) => {
        await requireBoardWriteAccessInTransaction(transaction, userId, boardId);
        const card = await findCardById(transaction, item.cardId, boardId);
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
          if (card.listId === input.targetListId) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          const destination = await findCardList(transaction, input.targetListId);
          if (!destination || destination.boardId !== boardId) throw accessErrors.notFound('List');
          if (destination.archivedAt) throw accessErrors.archived();
          if (destination.statusGroup === 'DONE' && card.list.statusGroup !== 'DONE') {
            await assertCardCanEnterDone(transaction, card.id);
          }
          const position = await nextCardPosition(transaction, input.targetListId);
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({
            where: { id: card.id },
            data: { listId: input.targetListId, position, updatedAt },
          });
          await writeActivity(transaction, {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_MOVED',
            details: { fromListId: card.listId, toListId: input.targetListId, bulk: true },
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
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_UPDATED',
            details: { fields: ['priority'], bulk: true },
          });
          return { cardId: card.id, updatedAt: updatedAt.toISOString() };
        }

        if (input.action === 'ASSIGN') {
          await requireBoardAssignee(transaction, input.userId, boardId);
          const existing = await transaction.cardAssignment.findUnique({
            where: { cardId_userId: { cardId: card.id, userId: input.userId } },
          });
          if (existing) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          await transaction.cardAssignment.create({
            data: { cardId: card.id, userId: input.userId },
          });
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({ where: { id: card.id }, data: { updatedAt } });
          await writeActivity(transaction, {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_ASSIGNED',
            details: { userId: input.userId, bulk: true },
          });
          let notified = false;
          if (input.userId !== userId) {
            await transaction.notification.create({
              data: {
                userId: input.userId,
                actorId: userId,
                boardId,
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
          const removed = await transaction.cardAssignment.deleteMany({
            where: { cardId: card.id, userId: input.userId },
          });
          if (removed.count === 0) {
            return { cardId: card.id, updatedAt: card.updatedAt.toISOString(), skipped: true };
          }
          const updatedAt = nextMonotonicTimestamp(card.updatedAt);
          await transaction.card.update({ where: { id: card.id }, data: { updatedAt } });
          await writeActivity(transaction, {
            boardId,
            cardId: card.id,
            actorId: userId,
            action: 'CARD_UNASSIGNED',
            details: { userId: input.userId, bulk: true },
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
          boardId,
          cardId: card.id,
          actorId: userId,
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
        failed.push({ cardId: item.cardId, code: error.code, message: error.message });
      } else {
        console.error('[bulkUpdateCards] unexpected error', {
          boardId,
          cardId: item.cardId,
          action: input.action,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          ...(typeof error === 'object' && error !== null && 'code' in error
            ? { errorCode: String((error as { code?: unknown }).code) }
            : {}),
        });
        failed.push({
          cardId: item.cardId,
          code: 'INTERNAL_ERROR',
          message: 'Không thể cập nhật Card',
        });
      }
    }
  }

  if (succeeded.some((entry) => !entry.skipped)) {
    try {
      await emitBoardChange(boardId, CHANGE_BY_ACTION[input.action]);
    } catch (error) {
      console.error('[bulkUpdateCards] failed to emit board change', {
        boardId,
        action: input.action,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  if (input.action === 'ASSIGN' && createdNotification && input.userId !== userId) {
    try {
      emitUserChange(input.userId, 'notifications');
    } catch (error) {
      console.error('[bulkUpdateCards] failed to emit user notification', {
        boardId,
        userId: input.userId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  return { action: input.action, succeeded, failed };
}
