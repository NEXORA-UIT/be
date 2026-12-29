import { Router, type Request, type RequestHandler, type Response } from 'express';
import { CardPriority, ListStatusGroup } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireInternalServiceKey } from '../../github/routes/index.js';

const uuid = z.string().uuid();
const limitSchema = z.coerce.number().int().min(1).max(200).default(20);

function boardIdParam(request: Request): string {
  const parsed = uuid.safeParse(request.params.boardId);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid boardId');
  return parsed.data;
}

const wrap =
  (fn: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => {
    fn(request, response).catch(next);
  };

export const aiInternalBoardRouter = Router();
aiInternalBoardRouter.use(requireInternalServiceKey);

aiInternalBoardRouter.get(
  '/boards/:boardId/summary',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const board = await prisma.board.findUnique({
      where: { id: boardId },
      select: {
        id: true,
        name: true,
        lists: {
          where: { archivedAt: null },
          orderBy: { position: 'asc' },
          select: { id: true, name: true, statusGroup: true },
        },
        cards: {
          where: { deletedAt: null, archivedAt: null },
          select: {
            id: true,
            listId: true,
            dueDate: true,
            list: { select: { statusGroup: true } },
          },
        },
      },
    });
    if (!board) throw accessErrors.notFound('Board');

    const now = new Date();
    const listCounts = new Map<string, number>();
    const statusCounts: Record<string, number> = { TODO: 0, IN_PROGRESS: 0, DONE: 0 };
    let overdueCards = 0;

    for (const card of board.cards) {
      listCounts.set(card.listId, (listCounts.get(card.listId) ?? 0) + 1);
      const group = card.list.statusGroup;
      statusCounts[group] = (statusCounts[group] ?? 0) + 1;
      if (card.dueDate && card.dueDate < now && group !== ListStatusGroup.DONE) {
        overdueCards++;
      }
    }

    response.json({
      board_id: board.id,
      title: board.name,
      total_cards: board.cards.length,
      overdue_cards: overdueCards,
      status_counts: statusCounts,
      lists: board.lists.map((list) => ({
        id: list.id,
        name: list.name,
        status_group: list.statusGroup,
        card_count: listCounts.get(list.id) ?? 0,
      })),
    });
  }),
);

async function handleCardsSearch(request: Request, response: Response) {
  const boardId = boardIdParam(request);
  const board = await prisma.board.findUnique({ where: { id: boardId }, select: { id: true } });
  if (!board) throw accessErrors.notFound('Board');

  const parsedLimit = limitSchema.safeParse(request.query.limit);
  if (!parsedLimit.success) throw new AppError(400, 'VALIDATION_ERROR', 'limit must be 1..200');
  const limit = parsedLimit.data;
  const parsedOffset = z.coerce.number().int().min(0).max(2_147_483_647).default(0)
    .safeParse(request.query.offset);
  if (!parsedOffset.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid offset');
  const offset = parsedOffset.data;

  const query = typeof request.query.query === 'string' ? request.query.query.trim() : '';
  const statusGroupRaw =
    typeof request.query.status_group === 'string'
      ? request.query.status_group.trim().toUpperCase()
      : '';
  const priorityRaw =
    typeof request.query.priority === 'string' ? request.query.priority.trim().toUpperCase() : '';
  const isOverdueRaw = typeof request.query.is_overdue === 'string' ? request.query.is_overdue : '';

  const now = new Date();
  const andClauses: Record<string, unknown>[] = [];
  const where: Record<string, unknown> = {
    boardId,
    deletedAt: null,
    archivedAt: null,
  };

  if (query) {
    andClauses.push({
      OR: [
        { title: { contains: query, mode: 'insensitive' } },
        { cardKey: { contains: query, mode: 'insensitive' } },
        { description: { contains: query, mode: 'insensitive' } },
      ],
    });
  }
  if (
    statusGroupRaw &&
    Object.values(ListStatusGroup).includes(statusGroupRaw as ListStatusGroup)
  ) {
    where.list = { statusGroup: statusGroupRaw as ListStatusGroup };
  }
  if (priorityRaw && Object.values(CardPriority).includes(priorityRaw as CardPriority)) {
    where.priority = priorityRaw as CardPriority;
  }
  if (isOverdueRaw === 'true') {
    where.dueDate = { lt: now };
    where.list = {
      ...(where.list as object | undefined),
      statusGroup: { not: ListStatusGroup.DONE },
    };
  } else if (isOverdueRaw === 'false') {
    andClauses.push({
      OR: [
        { dueDate: null },
        { dueDate: { gte: now } },
        { list: { statusGroup: ListStatusGroup.DONE } },
      ],
    });
  }
  if (andClauses.length > 0) {
    where.AND = andClauses;
  }

  const [totalCount, cards] = await Promise.all([
    prisma.card.count({ where }),
    prisma.card.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      skip: offset,
      take: limit,
      select: {
        id: true,
        cardKey: true,
        title: true,
        priority: true,
        dueDate: true,
        listId: true,
        updatedAt: true,
        list: { select: { name: true, statusGroup: true } },
      },
    }),
  ]);

  response.json({
    board_id: boardId,
    cards: cards.map((card) => ({
      id: card.id,
      card_key: card.cardKey,
      title: card.title,
      priority: card.priority,
      status_group: card.list.statusGroup,
      list_id: card.listId,
      list_name: card.list.name,
      due_date: card.dueDate ? card.dueDate.toISOString() : null,
      updated_at: card.updatedAt.toISOString(),
      is_overdue: Boolean(
        card.dueDate && card.dueDate < now && card.list.statusGroup !== ListStatusGroup.DONE,
      ),
    })),
    total_count: totalCount,
    has_more: totalCount > offset + cards.length,
  });
}

aiInternalBoardRouter.get('/boards/:boardId/cards', wrap(handleCardsSearch));
aiInternalBoardRouter.get('/boards/:boardId/cards/search', wrap(handleCardsSearch));

aiInternalBoardRouter.get(
  '/boards/:boardId/quick-notes',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const board = await prisma.board.findUnique({
      where: { id: boardId },
      select: {
        id: true,
        memberships: { select: { userId: true } },
      },
    });
    if (!board) throw accessErrors.notFound('Board');

    const parsedLimit = limitSchema.safeParse(request.query.limit);
    if (!parsedLimit.success) throw new AppError(400, 'VALIDATION_ERROR', 'limit must be 1..200');
    const limit = parsedLimit.data;
    const query = typeof request.query.query === 'string' ? request.query.query.trim() : '';
    const requestedUserIdRaw =
      typeof request.query.user_id === 'string' ? request.query.user_id.trim() : '';
    const requestedUserId = uuid.safeParse(requestedUserIdRaw).success ? requestedUserIdRaw : null;

    const memberIds = new Set(board.memberships.map((m) => m.userId));
    // Scope strictly to board-linked notes (converted to cards on this board) plus,
    // when an explicit board-member user_id is passed, that requesting user's own unconverted notes.
    // Never leak other members' personal unconverted QuickNotes.
    const scopeOr: Record<string, unknown>[] = [{ convertedCard: { boardId, deletedAt: null } }];
    if (requestedUserId && memberIds.has(requestedUserId)) {
      scopeOr.push({ userId: requestedUserId, convertedAt: null });
    }

    const where = {
      OR: scopeOr,
      ...(query ? { content: { contains: query, mode: 'insensitive' as const } } : {}),
    };

    const [totalCount, notes] = await Promise.all([
      prisma.quickNote.count({ where }),
      prisma.quickNote.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: limit,
        include: { user: { select: { fullName: true } } },
      }),
    ]);

    response.json({
      board_id: boardId,
      items: notes.map((note) => ({
        id: note.id,
        title: note.content.split('\n')[0]?.slice(0, 80) ?? null,
        content: note.content,
        updated_at: note.updatedAt.toISOString(),
        author_name: note.user.fullName,
      })),
      total_count: totalCount,
      truncated: totalCount > notes.length,
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/members-workload',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const board = await prisma.board.findUnique({
      where: { id: boardId },
      select: {
        id: true,
        memberships: {
          orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
          include: {
            user: {
              select: {
                id: true,
                fullName: true,
                skills: true,
              },
            },
          },
        },
        cards: {
          where: { deletedAt: null, archivedAt: null },
          select: {
            dueDate: true,
            list: { select: { statusGroup: true } },
            assignments: { select: { userId: true } },
          },
        },
      },
    });
    if (!board) throw accessErrors.notFound('Board');

    const now = new Date();
    const activeByUser = new Map<string, number>();
    const overdueByUser = new Map<string, number>();

    for (const card of board.cards) {
      if (card.list.statusGroup === ListStatusGroup.DONE) continue;
      const isOverdue = Boolean(card.dueDate && card.dueDate < now);
      for (const assignment of card.assignments) {
        activeByUser.set(assignment.userId, (activeByUser.get(assignment.userId) ?? 0) + 1);
        if (isOverdue) {
          overdueByUser.set(assignment.userId, (overdueByUser.get(assignment.userId) ?? 0) + 1);
        }
      }
    }

    response.json({
      board_id: boardId,
      members: board.memberships.map((m) => ({
        user_id: m.userId,
        display_name: m.user.fullName,
        username: m.githubUsername ?? null,
        role: m.role,
        specialty: m.specialty ?? null,
        skills: m.skills.length > 0 ? m.skills : m.user.skills,
        user_skills: m.user.skills,
        active_cards: activeByUser.get(m.userId) ?? 0,
        overdue_cards: overdueByUser.get(m.userId) ?? 0,
        max_active_cards: m.maxActiveCards,
      })),
    });
  }),
);
