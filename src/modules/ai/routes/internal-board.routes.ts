import { Router, type Request, type RequestHandler, type Response } from 'express';
import { CardPriority, GitActivityType, ListStatusGroup } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { attachmentStorage } from '../../../infrastructure/storage/attachment-storage.js';
import { ObjectStorageSizeLimitError } from '../../../infrastructure/storage/object-storage.js';
import { buildContentDisposition } from '../../knowledge-base/utils/document-file.util.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireInternalServiceKey } from '../../github/routes/index.js';

const uuid = z.string().uuid();
const limitSchema = z.coerce.number().int().min(1).max(200).default(20);
const detailLimitSchema = z.coerce.number().int().min(1).max(50).default(30);
const offsetSchema = z.coerce.number().int().min(0).max(2_147_483_647).default(0);
const MAX_INTERNAL_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDateBound(raw: unknown, endOfDay: boolean): Date | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (DATE_ONLY_RE.test(trimmed)) {
    const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const d = new Date(`${trimmed}${suffix}`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== trimmed ? null : d;
  }
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d;
}

function boardIdParam(request: Request): string {
  const parsed = uuid.safeParse(request.params.boardId);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid boardId');
  return parsed.data;
}

function uuidParam(request: Request, name: string): string {
  const parsed = uuid.safeParse(request.params[name]);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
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
  const parsedOffset = z.coerce
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .default(0)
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
  const dueFrom = parseIsoDateBound(request.query.due_from, false);
  const dueTo = parseIsoDateBound(request.query.due_to, true);
  if (typeof request.query.due_from === 'string' && request.query.due_from.trim() && !dueFrom) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid due_from ISO date');
  }
  if (typeof request.query.due_to === 'string' && request.query.due_to.trim() && !dueTo) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid due_to ISO date');
  }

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
  const dueDateFilter: Record<string, Date> = {};
  if (dueFrom) dueDateFilter.gte = dueFrom;
  if (dueTo) dueDateFilter.lte = dueTo;
  if (isOverdueRaw === 'true') {
    dueDateFilter.lt = dueDateFilter.lt && dueDateFilter.lt < now ? dueDateFilter.lt : now;
    andClauses.push({ list: { statusGroup: { not: ListStatusGroup.DONE } } });
  } else if (isOverdueRaw === 'false') {
    andClauses.push({
      OR: [
        { dueDate: null },
        { dueDate: { gte: now } },
        { list: { statusGroup: ListStatusGroup.DONE } },
      ],
    });
  }
  if (Object.keys(dueDateFilter).length > 0) {
    where.dueDate = dueDateFilter;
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
  '/boards/:boardId/playbook',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const board = await prisma.board.findUnique({
      where: { id: boardId },
      select: { id: true, playbookTemplate: true, playbookMarkdown: true },
    });
    if (!board) throw accessErrors.notFound('Board');

    response.json({
      board_id: board.id,
      playbook_template: board.playbookTemplate ?? null,
      playbook_markdown: board.playbookMarkdown ?? null,
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/labels',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const board = await prisma.board.findUnique({ where: { id: boardId }, select: { id: true } });
    if (!board) throw accessErrors.notFound('Board');

    const labels = await prisma.label.findMany({
      where: { boardId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, color: true },
    });

    response.json({
      board_id: boardId,
      labels,
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/cards/:cardId',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const cardId = uuidParam(request, 'cardId');
    const card = await prisma.card.findFirst({
      where: { id: cardId, boardId, deletedAt: null },
      select: {
        id: true,
        cardKey: true,
        title: true,
        description: true,
        priority: true,
        listId: true,
        startDate: true,
        dueDate: true,
        archivedAt: true,
        updatedAt: true,
        list: { select: { name: true, statusGroup: true } },
        assignments: {
          orderBy: { assignedAt: 'asc' },
          select: {
            userId: true,
            user: {
              select: {
                fullName: true,
                boardMemberships: {
                  where: { boardId },
                  select: { role: true, githubUsername: true },
                  take: 1,
                },
              },
            },
          },
        },
        labelLinks: {
          select: { label: { select: { id: true, name: true, color: true } } },
        },
        tasks: {
          orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
          select: { id: true, title: true, isCompleted: true, position: true },
        },
        dependencies: {
          where: { dependsOnCard: { deletedAt: null } },
          select: {
            id: true,
            dependsOnCard: {
              select: {
                id: true,
                cardKey: true,
                title: true,
                list: { select: { statusGroup: true } },
              },
            },
          },
        },
        attachments: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            createdAt: true,
            user: { select: { fullName: true } },
          },
        },
        gitActivities: {
          orderBy: { occurredAt: 'desc' },
          take: 25,
          select: {
            id: true,
            activityType: true,
            externalId: true,
            title: true,
            authorName: true,
            branchName: true,
            prState: true,
            url: true,
            occurredAt: true,
            connection: { select: { repoFullName: true } },
          },
        },
      },
    });
    if (!card) throw accessErrors.notFound('Card');

    const now = new Date();
    response.json({
      board_id: boardId,
      id: card.id,
      card_key: card.cardKey,
      title: card.title,
      description: card.description,
      priority: card.priority,
      status_group: card.list.statusGroup,
      list_id: card.listId,
      list_name: card.list.name,
      start_date: card.startDate ? card.startDate.toISOString() : null,
      due_date: card.dueDate ? card.dueDate.toISOString() : null,
      archived_at: card.archivedAt ? card.archivedAt.toISOString() : null,
      updated_at: card.updatedAt.toISOString(),
      is_overdue: Boolean(
        card.dueDate && card.dueDate < now && card.list.statusGroup !== ListStatusGroup.DONE,
      ),
      assignees: card.assignments.map((a) => {
        const membership = a.user.boardMemberships[0];
        return {
          user_id: a.userId,
          display_name: a.user.fullName,
          username: membership?.githubUsername ?? null,
          role: membership?.role ?? null,
        };
      }),
      labels: card.labelLinks.map((l) => ({
        id: l.label.id,
        name: l.label.name,
        color: l.label.color,
      })),
      tasks: card.tasks.map((t) => ({
        id: t.id,
        title: t.title,
        is_completed: t.isCompleted,
        position: t.position,
      })),
      dependencies: card.dependencies.map((d) => ({
        id: d.id,
        card_id: d.dependsOnCard.id,
        card_key: d.dependsOnCard.cardKey,
        title: d.dependsOnCard.title,
        status_group: d.dependsOnCard.list.statusGroup,
      })),
      attachments_meta: card.attachments.map((att) => ({
        id: att.id,
        file_name: att.fileName,
        file_size: att.fileSize,
        mime_type: att.mimeType,
        uploaded_by_name: att.user.fullName,
        created_at: att.createdAt.toISOString(),
      })),
      git_activities: card.gitActivities.map((g) => ({
        id: g.id,
        repository: g.connection.repoFullName,
        kind: g.activityType === GitActivityType.COMMIT ? 'commit' : 'pull_request',
        identifier:
          g.activityType === GitActivityType.COMMIT
            ? g.externalId.split('#')[0]!.slice(0, 7)
            : g.externalId.split('#')[0],
        title: g.title,
        author: g.authorName,
        branch: g.branchName,
        state: g.prState ? g.prState.toLowerCase() : null,
        url: g.url,
        timestamp: g.occurredAt.toISOString(),
      })),
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/cards/:cardId/comments',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const cardId = uuidParam(request, 'cardId');
    const parsedLimit = detailLimitSchema.safeParse(request.query.limit);
    if (!parsedLimit.success) throw new AppError(400, 'VALIDATION_ERROR', 'limit must be 1..50');
    const parsedOffset = offsetSchema.safeParse(request.query.offset);
    if (!parsedOffset.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid offset');

    const card = await prisma.card.findFirst({
      where: { id: cardId, boardId, deletedAt: null },
      select: { id: true },
    });
    if (!card) throw accessErrors.notFound('Card');

    const where = { cardId, deletedAt: null };
    const [totalCount, comments] = await Promise.all([
      prisma.comment.count({ where }),
      prisma.comment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: parsedOffset.data,
        take: parsedLimit.data,
        select: {
          id: true,
          content: true,
          userId: true,
          createdAt: true,
          updatedAt: true,
          metadata: true,
          user: { select: { fullName: true } },
        },
      }),
    ]);

    response.json({
      board_id: boardId,
      card_id: cardId,
      comments: comments.map((c) => ({
        id: c.id,
        content: c.content,
        author_id: c.userId,
        author_name: c.user.fullName,
        metadata: c.metadata ?? null,
        created_at: c.createdAt.toISOString(),
        updated_at: c.updatedAt.toISOString(),
      })),
      total_count: totalCount,
      has_more: totalCount > parsedOffset.data + comments.length,
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/cards/:cardId/activity',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const cardId = uuidParam(request, 'cardId');
    const parsedLimit = detailLimitSchema.safeParse(request.query.limit);
    if (!parsedLimit.success) throw new AppError(400, 'VALIDATION_ERROR', 'limit must be 1..50');
    const parsedOffset = offsetSchema.safeParse(request.query.offset);
    if (!parsedOffset.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid offset');

    const card = await prisma.card.findFirst({
      where: { id: cardId, boardId, deletedAt: null },
      select: { id: true },
    });
    if (!card) throw accessErrors.notFound('Card');

    const where = { boardId, cardId };
    const [totalCount, logs] = await Promise.all([
      prisma.activityLog.count({ where }),
      prisma.activityLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: parsedOffset.data,
        take: parsedLimit.data,
        select: {
          id: true,
          action: true,
          actorId: true,
          details: true,
          createdAt: true,
          actor: { select: { fullName: true } },
        },
      }),
    ]);

    response.json({
      board_id: boardId,
      card_id: cardId,
      items: logs.map((log) => ({
        id: log.id,
        action: log.action,
        actor_id: log.actorId,
        actor_name: log.actor.fullName,
        details: log.details ?? null,
        created_at: log.createdAt.toISOString(),
      })),
      total_count: totalCount,
      has_more: totalCount > parsedOffset.data + logs.length,
    });
  }),
);

aiInternalBoardRouter.get(
  '/boards/:boardId/cards/:cardId/attachments/:attachmentId/content',
  wrap(async (request, response) => {
    const boardId = boardIdParam(request);
    const cardId = uuidParam(request, 'cardId');
    const attachmentId = uuidParam(request, 'attachmentId');

    const attachment = await prisma.attachment.findFirst({
      where: {
        id: attachmentId,
        cardId,
        card: { boardId, deletedAt: null },
      },
      select: {
        id: true,
        fileName: true,
        fileSize: true,
        mimeType: true,
        storageKey: true,
      },
    });
    if (!attachment) throw accessErrors.notFound('Attachment');
    if (attachment.fileSize > MAX_INTERNAL_ATTACHMENT_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Attachment exceeds 15 MB internal read limit');
    }
    if (!attachment.storageKey) {
      throw new AppError(404, 'NOT_FOUND', 'Attachment content is not available in storage');
    }

    let content: Buffer;
    try {
      content = await attachmentStorage.get(attachment.storageKey, MAX_INTERNAL_ATTACHMENT_BYTES);
    } catch (error) {
      if (error instanceof ObjectStorageSizeLimitError) {
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Attachment exceeds 15 MB internal read limit');
      }
      throw accessErrors.notFound('Attachment content');
    }

    response.setHeader('Content-Type', attachment.mimeType || 'application/octet-stream');
    response.setHeader('Content-Disposition', buildContentDisposition(attachment.fileName));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Length', String(content.byteLength));
    response.status(200).send(content);
  }),
);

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
    const parsedOffset = offsetSchema.safeParse(request.query.offset);
    if (!parsedOffset.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid offset');
    const offset = parsedOffset.data;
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
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: offset,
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
      has_more: totalCount > offset + notes.length,
      truncated: totalCount > offset + notes.length,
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
        functional_role: m.functionalRole ?? null,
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
