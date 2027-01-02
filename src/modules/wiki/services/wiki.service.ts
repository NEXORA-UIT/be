import {
  BoardRole,
  Prisma,
  WikiIndexStatus,
  WikiLinkType,
  WikiVisibility,
  WorkspaceRole,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import {
  slugifyWikiTitle,
  type CreateWikiPageInput,
  type RollbackWikiPageInput,
  type UpdateWikiPageInput,
  type WikiTreeQuery,
} from '../dto/wiki.schema.js';
import { extractWikiLinkTokens } from '../utils/wiki-links.util.js';
import {
  canReadWikiPage,
  canWriteWikiPage,
  loadUserWikiContext,
  type UserWikiContext,
} from './wiki-rbac.service.js';
import { safeDeleteWikiIndex, safeEnqueueWikiReindex } from './wiki-async.service.js';

const STARTER_WIKI_PAGES = [
  {
    slug: 'overview',
    title: 'Overview',
    isPinned: true,
    contentMarkdown: [
      '# Workspace Overview',
      '',
      'Welcome to the Living Wiki. Start here to navigate core project documentation.',
      '',
      '- [[architecture-api]] — System architecture and API contracts',
      '- [[sprint-playbook]] — Delivery rituals and sprint workflow',
      '- [[glossary]] — Shared domain terminology',
      '- [[onboarding]] — Getting started guide for new members',
    ].join('\n'),
  },
  {
    slug: 'architecture-api',
    title: 'Architecture & API',
    isPinned: false,
    contentMarkdown: [
      '# Architecture & API',
      '',
      'Document high-level services, data models, and API contracts here.',
      '',
      'Back to [[overview]].',
    ].join('\n'),
  },
  {
    slug: 'sprint-playbook',
    title: 'Sprint Playbook',
    isPinned: false,
    contentMarkdown: [
      '# Sprint Playbook',
      '',
      'Outline sprint planning, code review, QA sign-off, and release checklists.',
      '',
      'Back to [[overview]].',
    ].join('\n'),
  },
  {
    slug: 'glossary',
    title: 'Glossary',
    isPinned: false,
    contentMarkdown: [
      '# Glossary',
      '',
      'Define key acronyms, domain concepts, and team terms consistently.',
      '',
      'Back to [[overview]].',
    ].join('\n'),
  },
  {
    slug: 'onboarding',
    title: 'Onboarding',
    isPinned: false,
    contentMarkdown: [
      '# Onboarding',
      '',
      'Step-by-step setup instructions and key links for new teammates.',
      '',
      'Read [[overview]] and [[architecture-api]] next.',
    ].join('\n'),
  },
] as const;

type TxClient = Prisma.TransactionClient;

const wikiPageSummarySelect = {
  id: true,
  workspaceId: true,
  boardId: true,
  parentId: true,
  slug: true,
  title: true,
  visibility: true,
  allowedUserIds: true,
  allowedFunctionalRoles: true,
  isPinned: true,
  indexStatus: true,
  lastIndexedAt: true,
  chunkCount: true,
  isPotentiallyStale: true,
  staleReason: true,
  version: true,
  createdBy: true,
  updatedBy: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function isSlugUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  const targetStr = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return (
    targetStr.includes('slug') ||
    targetStr.includes('WikiPage_workspaceId_slug') ||
    targetStr.includes('WikiPage_workspaceId_boardId_slug')
  );
}

function isVersionUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  const targetStr = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return targetStr.includes('version') || targetStr.includes('WikiPageVersion_pageId_version');
}

async function requireWritableWorkspace(userId: string, workspaceId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  if (access.archivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  return access;
}

async function assertBoardScopeAccess(
  boardId: string,
  workspaceId: string,
  ctx: UserWikiContext,
): Promise<void> {
  const board = await prisma.board.findFirst({
    where: { id: boardId, workspaceId },
    select: { id: true },
  });
  if (!board) throw accessErrors.notFound('Board');
  if (ctx.wsRole !== WorkspaceRole.OWNER && !ctx.boardMembershipsByBoardId.has(boardId)) {
    throw accessErrors.forbidden();
  }
}

async function assertValidParent(
  tx: TxClient,
  workspaceId: string,
  parentId: string,
  ctx: UserWikiContext,
  selfId?: string,
): Promise<void> {
  if (selfId && parentId === selfId) {
    throw new AppError(400, ERROR_CODE.validation, 'A wiki page cannot be its own parent');
  }

  let currentId: string | null = parentId;
  const visited = new Set<string>();
  if (selfId) visited.add(selfId);

  while (currentId) {
    if (visited.has(currentId)) {
      throw new AppError(400, ERROR_CODE.validation, 'Parent assignment would create a cycle');
    }
    visited.add(currentId);

    const parent: {
      id: string;
      workspaceId: string;
      parentId: string | null;
      deletedAt: Date | null;
      boardId: string | null;
      visibility: WikiVisibility;
      allowedUserIds: string[];
      allowedFunctionalRoles: string[];
      createdBy: string;
    } | null = await tx.wikiPage.findUnique({
      where: { id: currentId },
      select: {
        id: true,
        workspaceId: true,
        parentId: true,
        deletedAt: true,
        boardId: true,
        visibility: true,
        allowedUserIds: true,
        allowedFunctionalRoles: true,
        createdBy: true,
      },
    });

    if (!parent || parent.workspaceId !== workspaceId || parent.deletedAt) {
      if (currentId === parentId) {
        throw accessErrors.notFound('Parent wiki page');
      }
      break;
    }

    if (currentId === parentId && !canReadWikiPage(parent, ctx))
      throw accessErrors.notFound('Parent wiki page');

    currentId = parent.parentId;
  }
}

async function assertSlugAvailable(
  tx: TxClient,
  workspaceId: string,
  boardId: string | null,
  slug: string,
  excludePageId?: string,
): Promise<void> {
  const existing = await tx.wikiPage.findFirst({
    where: {
      workspaceId,
      boardId,
      slug,
      deletedAt: null,
      ...(excludePageId ? { id: { not: excludePageId } } : {}),
    },
    select: { id: true },
  });

  if (existing) {
    throw new AppError(
      409,
      ERROR_CODE.conflict,
      `A wiki page with slug "${slug}" already exists in this scope`,
    );
  }
}

export async function syncWikiLinksInTx(
  tx: TxClient,
  params: {
    sourcePageId: string;
    workspaceId: string;
    boardId: string | null;
    contentMarkdown: string;
  },
): Promise<void> {
  const { sourcePageId, workspaceId, boardId, contentMarkdown } = params;
  await tx.wikiLink.deleteMany({ where: { sourcePageId } });

  const { pageSlugs, cardKeys, prUrls } = extractWikiLinkTokens(contentMarkdown);
  const rows: Prisma.WikiLinkCreateManyInput[] = [];

  if (pageSlugs.length > 0) {
    const candidatePages = await tx.wikiPage.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        slug: { in: pageSlugs },
      },
      select: { id: true, slug: true, boardId: true },
    });

    const pagesBySlug = new Map<string, Array<{ id: string; boardId: string | null }>>();
    for (const candidate of candidatePages) {
      const list = pagesBySlug.get(candidate.slug) ?? [];
      list.push({ id: candidate.id, boardId: candidate.boardId });
      pagesBySlug.set(candidate.slug, list);
    }

    const seenTargetPageIds = new Set<string>();
    for (const slug of pageSlugs) {
      const candidates = pagesBySlug.get(slug);
      if (!candidates || candidates.length === 0) continue;

      // Prefer same boardId, then workspace wiki (boardId: null), then first match
      const target =
        (boardId ? candidates.find((c) => c.boardId === boardId) : undefined) ??
        candidates.find((c) => c.boardId === null) ??
        candidates.sort((a, b) => a.id.localeCompare(b.id))[0]!;

      if (target.id === sourcePageId || seenTargetPageIds.has(target.id)) continue;
      seenTargetPageIds.add(target.id);

      rows.push({
        sourcePageId,
        targetPageId: target.id,
        linkType: WikiLinkType.WIKI_PAGE,
      });
    }
  }

  if (cardKeys.length > 0) {
    const candidateCards = await tx.card.findMany({
      where: {
        deletedAt: null,
        cardKey: { in: cardKeys },
        board: { workspaceId },
      },
      select: { id: true, cardKey: true, boardId: true },
    });

    const cardsByKey = new Map<string, Array<{ id: string; boardId: string }>>();
    for (const card of candidateCards) {
      const key = card.cardKey.toUpperCase();
      const list = cardsByKey.get(key) ?? [];
      list.push({ id: card.id, boardId: card.boardId });
      cardsByKey.set(key, list);
    }

    const seenTargetCardIds = new Set<string>();
    for (const cardKey of cardKeys) {
      const candidates = cardsByKey.get(cardKey);
      if (!candidates || candidates.length === 0) continue;

      const sorted = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
      const sameBoard = boardId ? sorted.find((c) => c.boardId === boardId) : undefined;
      // Reject ambiguous cross-board matches when multiple boards share the same cardKey
      const target = sameBoard ?? (sorted.length === 1 ? sorted[0] : undefined);
      if (!target || seenTargetCardIds.has(target.id)) continue;
      seenTargetCardIds.add(target.id);

      rows.push({
        sourcePageId,
        targetCardId: target.id,
        linkType: WikiLinkType.CARD,
      });
    }
  }

  for (const prUrl of prUrls) {
    rows.push({
      sourcePageId,
      targetPrUrl: prUrl,
      linkType: WikiLinkType.GITHUB_PR,
    });
  }

  if (rows.length > 0) {
    await tx.wikiLink.createMany({ data: rows });
  }
}

export async function getWikiTree(userId: string, workspaceId: string, query: WikiTreeQuery) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);
  if (query.boardId) await assertBoardScopeAccess(query.boardId, workspaceId, ctx);

  const [allPages, boards] = await Promise.all([
    prisma.wikiPage.findMany({
      where: {
        workspaceId,
        ...(query.includeTrash ? {} : { deletedAt: null }),
        ...(query.boardId ? { boardId: query.boardId } : {}),
      },
      orderBy: [{ isPinned: 'desc' }, { updatedAt: 'desc' }],
      select: wikiPageSummarySelect,
    }),
    prisma.board.findMany({
      where: {
        workspaceId,
        ...(query.boardId ? { id: query.boardId } : {}),
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, archivedAt: true },
    }),
  ]);

  const readablePages = allPages.filter((page) => canReadWikiPage(page, ctx));
  const activePages = readablePages.filter((page) => page.deletedAt === null);
  const trashPages = query.includeTrash
    ? readablePages.filter((page) => page.deletedAt !== null)
    : undefined;

  const workspacePages = activePages.filter((page) => page.boardId === null);
  const accessibleBoards = boards.filter(
    (board) => ctx.wsRole === WorkspaceRole.OWNER || ctx.boardMembershipsByBoardId.has(board.id),
  );

  const boardSpaces = accessibleBoards.map((board) => ({
    boardId: board.id,
    boardName: board.name,
    isArchived: Boolean(board.archivedAt),
    pages: activePages.filter((page) => page.boardId === board.id),
  }));

  return {
    workspacePages,
    boardSpaces,
    ...(query.includeTrash ? { trash: trashPages ?? [] } : {}),
  };
}

export async function listWikiTrash(userId: string, workspaceId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const deletedPages = await prisma.wikiPage.findMany({
    where: { workspaceId, deletedAt: { not: null } },
    orderBy: { deletedAt: 'desc' },
    select: wikiPageSummarySelect,
  });

  return deletedPages.filter((page) => canReadWikiPage(page, ctx));
}

export async function createWikiPage(
  userId: string,
  workspaceId: string,
  input: CreateWikiPageInput,
) {
  const access = await requireWritableWorkspace(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const boardId = input.boardId ?? null;
  if (boardId) {
    await assertBoardScopeAccess(boardId, workspaceId, ctx);
  }

  const visibility = input.visibility ?? WikiVisibility.WORKSPACE;
  if (visibility === WikiVisibility.BOARD && !boardId) {
    throw new AppError(400, ERROR_CODE.validation, 'BOARD visibility requires a boardId');
  }

  const slug = input.slug ?? slugifyWikiTitle(input.title);
  const contentMarkdown = input.contentMarkdown ?? '';

  try {
    const created = await prisma.$transaction(async (tx) => {
      if (input.parentId) {
        await assertValidParent(tx, workspaceId, input.parentId, ctx);
      }

      await assertSlugAvailable(tx, workspaceId, boardId, slug);

      const createdPage = await tx.wikiPage.create({
        data: {
          workspaceId,
          boardId,
          parentId: input.parentId ?? null,
          slug,
          title: input.title,
          contentMarkdown,
          visibility,
          allowedUserIds: input.allowedUserIds ?? [],
          allowedFunctionalRoles: input.allowedFunctionalRoles ?? [],
          isPinned: input.isPinned ?? false,
          indexStatus: WikiIndexStatus.QUEUED,
          version: 1,
          createdBy: userId,
          updatedBy: userId,
        },
      });

      await tx.wikiPageVersion.create({
        data: {
          pageId: createdPage.id,
          version: 1,
          title: createdPage.title,
          contentMarkdown: createdPage.contentMarkdown,
          editedBy: userId,
        },
      });

      await syncWikiLinksInTx(tx, {
        sourcePageId: createdPage.id,
        workspaceId,
        boardId: createdPage.boardId,
        contentMarkdown: createdPage.contentMarkdown,
      });

      return createdPage;
    });

    safeEnqueueWikiReindex({
      pageId: created.id,
      workspaceId: created.workspaceId,
      boardId: created.boardId,
      version: created.version,
    });

    return created;
  } catch (error) {
    if (isSlugUniqueConstraintError(error)) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        `A wiki page with slug "${slug}" already exists in this scope`,
      );
    }
    throw error;
  }
}

export async function getWikiPageById(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId, deletedAt: null },
    include: {
      outgoingLinks: {
        include: {
          targetPage: {
            select: {
              id: true,
              workspaceId: true,
              boardId: true,
              slug: true,
              title: true,
              visibility: true,
              allowedUserIds: true,
              allowedFunctionalRoles: true,
              createdBy: true,
              deletedAt: true,
            },
          },
          targetCard: {
            select: {
              id: true,
              boardId: true,
              cardKey: true,
              title: true,
              deletedAt: true,
            },
          },
        },
      },
      incomingLinks: {
        where: { linkType: WikiLinkType.WIKI_PAGE },
        include: {
          sourcePage: {
            select: {
              id: true,
              workspaceId: true,
              boardId: true,
              slug: true,
              title: true,
              visibility: true,
              allowedUserIds: true,
              allowedFunctionalRoles: true,
              createdBy: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });

  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canReadWikiPage(page, ctx)) throw accessErrors.forbidden();

  const outgoingLinks = page.outgoingLinks.filter((link) => {
    if (link.linkType === WikiLinkType.WIKI_PAGE) {
      return Boolean(
        link.targetPage &&
        link.targetPage.deletedAt === null &&
        canReadWikiPage(link.targetPage, ctx),
      );
    }
    if (link.linkType === WikiLinkType.CARD) {
      return Boolean(
        link.targetCard &&
        link.targetCard.deletedAt === null &&
        (ctx.wsRole === WorkspaceRole.OWNER ||
          ctx.boardMembershipsByBoardId.has(link.targetCard.boardId)),
      );
    }
    return true;
  });

  const backlinks = page.incomingLinks
    .filter((link) => link.sourcePage.deletedAt === null && canReadWikiPage(link.sourcePage, ctx))
    .map((link) => ({
      id: link.id,
      sourcePageId: link.sourcePage.id,
      slug: link.sourcePage.slug,
      title: link.sourcePage.title,
      boardId: link.sourcePage.boardId,
    }));

  const { outgoingLinks: _rawOut, incomingLinks: _rawIn, ...pageData } = page;
  void _rawOut;
  void _rawIn;

  return {
    ...pageData,
    outgoingLinks: outgoingLinks.map((link) => ({
      id: link.id,
      linkType: link.linkType,
      targetPageId: link.targetPageId,
      targetPage: link.targetPage
        ? {
            id: link.targetPage.id,
            slug: link.targetPage.slug,
            title: link.targetPage.title,
            boardId: link.targetPage.boardId,
          }
        : null,
      targetCardId: link.targetCardId,
      targetCard: link.targetCard
        ? {
            id: link.targetCard.id,
            cardKey: link.targetCard.cardKey,
            title: link.targetCard.title,
            boardId: link.targetCard.boardId,
          }
        : null,
      targetPrUrl: link.targetPrUrl,
    })),
    backlinks,
  };
}

export async function updateWikiPage(
  userId: string,
  workspaceId: string,
  pageId: string,
  input: UpdateWikiPageInput,
) {
  const access = await requireWritableWorkspace(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.wikiPage.findFirst({
        where: { id: pageId, workspaceId, deletedAt: null },
      });
      if (!existing) throw accessErrors.notFound('Wiki page');
      if (!canWriteWikiPage(existing, ctx)) throw accessErrors.forbidden();

      if (existing.version !== input.version) {
        throw new AppError(
          409,
          ERROR_CODE.conflict,
          'Wiki page was updated by another session. Please refresh and try again.',
        );
      }

      const nextBoardId = input.boardId !== undefined ? input.boardId : existing.boardId;
      const nextVisibility = input.visibility ?? existing.visibility;
      if (nextBoardId && nextBoardId !== existing.boardId) {
        await assertBoardScopeAccess(nextBoardId, workspaceId, ctx);
        if (
          (existing.visibility === WikiVisibility.BOARD ||
            nextVisibility === WikiVisibility.BOARD) &&
          ctx.wsRole !== WorkspaceRole.OWNER &&
          ctx.boardMembershipsByBoardId.get(nextBoardId)?.role !== BoardRole.PM
        ) {
          throw accessErrors.forbidden();
        }
      }

      if (existing.boardId !== null && nextBoardId === null && ctx.wsRole !== WorkspaceRole.OWNER) {
        throw accessErrors.forbidden();
      }
      if (nextVisibility === WikiVisibility.BOARD && !nextBoardId) {
        throw new AppError(400, ERROR_CODE.validation, 'BOARD visibility requires a boardId');
      }

      if (input.parentId !== undefined && input.parentId !== null) {
        await assertValidParent(tx, workspaceId, input.parentId, ctx, pageId);
      }

      const nextSlug = input.slug ?? existing.slug;
      if (nextSlug !== existing.slug || nextBoardId !== existing.boardId) {
        await assertSlugAvailable(tx, workspaceId, nextBoardId, nextSlug, pageId);
      }

      const nextVersion = existing.version + 1;
      const nextTitle = input.title ?? existing.title;
      const nextContent =
        input.contentMarkdown !== undefined ? input.contentMarkdown : existing.contentMarkdown;
      const contentChanged = nextContent !== existing.contentMarkdown;

      const updateResult = await tx.wikiPage.updateMany({
        where: {
          id: pageId,
          workspaceId,
          deletedAt: null,
          version: input.version,
        },
        data: {
          title: nextTitle,
          slug: nextSlug,
          contentMarkdown: nextContent,
          boardId: nextBoardId,
          parentId: input.parentId !== undefined ? input.parentId : existing.parentId,
          visibility: nextVisibility,
          allowedUserIds: input.allowedUserIds ?? existing.allowedUserIds,
          allowedFunctionalRoles: input.allowedFunctionalRoles ?? existing.allowedFunctionalRoles,
          isPinned: input.isPinned ?? existing.isPinned,
          indexStatus: WikiIndexStatus.QUEUED,
          indexError: null,
          ...(contentChanged ? { isPotentiallyStale: false, staleReason: null } : {}),
          version: nextVersion,
          updatedBy: userId,
        },
      });
      if (updateResult.count === 0) {
        throw new AppError(
          409,
          ERROR_CODE.conflict,
          'Wiki page was updated by another session. Please refresh and try again.',
        );
      }

      const updated = await tx.wikiPage.findUniqueOrThrow({ where: { id: pageId } });

      await tx.wikiPageVersion.create({
        data: {
          pageId: updated.id,
          version: nextVersion,
          title: updated.title,
          contentMarkdown: updated.contentMarkdown,
          editedBy: userId,
        },
      });

      if (contentChanged || nextBoardId !== existing.boardId) {
        await syncWikiLinksInTx(tx, {
          sourcePageId: updated.id,
          workspaceId,
          boardId: updated.boardId,
          contentMarkdown: updated.contentMarkdown,
        });
      }

      return updated;
    });

    safeEnqueueWikiReindex({
      pageId: updated.id,
      workspaceId: updated.workspaceId,
      boardId: updated.boardId,
      version: updated.version,
    });

    return updated;
  } catch (error) {
    if (isVersionUniqueConstraintError(error)) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'Wiki page was updated by another session. Please refresh and try again.',
      );
    }
    if (isSlugUniqueConstraintError(error)) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'A wiki page with that slug already exists in this scope',
      );
    }
    throw error;
  }
}

export async function softDeleteWikiPage(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWritableWorkspace(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const deleted = await prisma.$transaction(async (tx) => {
    const existing = await tx.wikiPage.findFirst({
      where: { id: pageId, workspaceId, deletedAt: null },
    });
    if (!existing) throw accessErrors.notFound('Wiki page');
    if (!canWriteWikiPage(existing, ctx)) throw accessErrors.forbidden();
    const result = await tx.wikiPage.updateMany({
      where: { id: pageId, workspaceId, deletedAt: null, version: existing.version },
      data: { deletedAt: new Date(), updatedBy: userId, version: { increment: 1 } },
    });
    if (!result.count)
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'Wiki page was updated by another session. Please refresh and try again.',
      );
    return tx.wikiPage.findUniqueOrThrow({ where: { id: pageId }, select: wikiPageSummarySelect });
  });
  safeDeleteWikiIndex(pageId);
  return deleted;
}

export async function restoreWikiPage(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWritableWorkspace(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  try {
    const restored = await prisma.$transaction(async (tx) => {
      const existing = await tx.wikiPage.findFirst({
        where: { id: pageId, workspaceId, deletedAt: { not: null } },
      });
      if (!existing) throw accessErrors.notFound('Deleted wiki page');
      if (!canWriteWikiPage(existing, ctx)) throw accessErrors.forbidden();

      await assertSlugAvailable(tx, workspaceId, existing.boardId, existing.slug, pageId);

      const restoreResult = await tx.wikiPage.updateMany({
        where: {
          id: pageId,
          workspaceId,
          deletedAt: existing.deletedAt,
          version: existing.version,
        },
        data: {
          deletedAt: null,
          indexStatus: WikiIndexStatus.QUEUED,
          indexError: null,
          updatedBy: userId,
          version: { increment: 1 },
        },
      });
      if (!restoreResult.count)
        throw new AppError(
          409,
          ERROR_CODE.conflict,
          'Wiki page was updated by another session. Please refresh and try again.',
        );
      const restored = await tx.wikiPage.findUniqueOrThrow({ where: { id: pageId } });

      await syncWikiLinksInTx(tx, {
        sourcePageId: restored.id,
        workspaceId,
        boardId: restored.boardId,
        contentMarkdown: restored.contentMarkdown,
      });

      return restored;
    });

    safeEnqueueWikiReindex({
      pageId: restored.id,
      workspaceId: restored.workspaceId,
      boardId: restored.boardId,
      version: restored.version,
    });

    return restored;
  } catch (error) {
    if (isSlugUniqueConstraintError(error)) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'Cannot restore page because another active page uses the same slug in this scope',
      );
    }
    throw error;
  }
}

export async function listWikiPageVersions(userId: string, workspaceId: string, pageId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const page = await prisma.wikiPage.findFirst({
    where: { id: pageId, workspaceId },
  });
  if (!page) throw accessErrors.notFound('Wiki page');
  if (!canReadWikiPage(page, ctx)) throw accessErrors.forbidden();

  return prisma.wikiPageVersion.findMany({
    where: { pageId },
    orderBy: { version: 'desc' },
    take: 50,
    include: {
      editor: {
        select: { id: true, fullName: true, avatarUrl: true },
      },
    },
  });
}

export async function rollbackWikiPage(
  userId: string,
  workspaceId: string,
  pageId: string,
  input: RollbackWikiPageInput,
) {
  const access = await requireWritableWorkspace(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  try {
    const rolledBack = await prisma.$transaction(async (tx) => {
      const existing = await tx.wikiPage.findFirst({
        where: { id: pageId, workspaceId, deletedAt: null },
      });
      if (!existing) throw accessErrors.notFound('Wiki page');
      if (!canWriteWikiPage(existing, ctx)) throw accessErrors.forbidden();

      const expectedVersion = input.version ?? existing.version;
      if (existing.version !== expectedVersion) {
        throw new AppError(
          409,
          ERROR_CODE.conflict,
          'Wiki page was updated by another session. Please refresh and try again.',
        );
      }

      const targetSnapshot = await tx.wikiPageVersion.findUnique({
        where: {
          pageId_version: {
            pageId,
            version: input.targetVersion,
          },
        },
      });
      if (!targetSnapshot) throw accessErrors.notFound('Wiki page version');

      const nextVersion = existing.version + 1;

      const updateResult = await tx.wikiPage.updateMany({
        where: {
          id: pageId,
          workspaceId,
          deletedAt: null,
          version: expectedVersion,
        },
        data: {
          title: targetSnapshot.title,
          contentMarkdown: targetSnapshot.contentMarkdown,
          indexStatus: WikiIndexStatus.QUEUED,
          indexError: null,
          isPotentiallyStale: false,
          staleReason: null,
          version: nextVersion,
          updatedBy: userId,
        },
      });
      if (updateResult.count === 0) {
        throw new AppError(
          409,
          ERROR_CODE.conflict,
          'Wiki page was updated by another session. Please refresh and try again.',
        );
      }

      const updated = await tx.wikiPage.findUniqueOrThrow({ where: { id: pageId } });

      await tx.wikiPageVersion.create({
        data: {
          pageId: updated.id,
          version: nextVersion,
          title: updated.title,
          contentMarkdown: updated.contentMarkdown,
          editedBy: userId,
        },
      });

      await syncWikiLinksInTx(tx, {
        sourcePageId: updated.id,
        workspaceId,
        boardId: updated.boardId,
        contentMarkdown: updated.contentMarkdown,
      });

      return updated;
    });

    safeEnqueueWikiReindex({
      pageId: rolledBack.id,
      workspaceId: rolledBack.workspaceId,
      boardId: rolledBack.boardId,
      version: rolledBack.version,
    });

    return rolledBack;
  } catch (error) {
    if (isVersionUniqueConstraintError(error)) {
      throw new AppError(
        409,
        ERROR_CODE.conflict,
        'Wiki page was updated by another session. Please refresh and try again.',
      );
    }
    throw error;
  }
}

export type WikiGraphNode = {
  id: string;
  type: 'WIKI_PAGE' | 'CARD' | 'GITHUB_PR' | 'DOCUMENT';
  label: string;
  slug?: string;
  boardId?: string | null;
  url?: string;
  cardKey?: string;
};

export type WikiGraphEdge = {
  id: string;
  source: string;
  target: string;
  linkType: WikiLinkType;
};

export async function getWikiGraph(userId: string, workspaceId: string) {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);

  const [pages, documents] = await Promise.all([
    prisma.wikiPage.findMany({
      where: { workspaceId, deletedAt: null },
      select: wikiPageSummarySelect,
    }),
    prisma.knowledgeDocument.findMany({
      where: {
        deletedAt: null,
        board: { workspaceId },
      },
      select: {
        id: true,
        boardId: true,
        fileName: true,
        status: true,
      },
    }),
  ]);

  const readablePages = pages.filter((page) => canReadWikiPage(page, ctx));
  const readablePageIds = new Set(readablePages.map((page) => page.id));

  const links =
    readablePageIds.size > 0
      ? await prisma.wikiLink.findMany({
          where: { sourcePageId: { in: Array.from(readablePageIds) } },
          include: {
            targetCard: {
              select: { id: true, boardId: true, cardKey: true, title: true, deletedAt: true },
            },
          },
        })
      : [];

  const nodesById = new Map<string, WikiGraphNode>();
  const edges: WikiGraphEdge[] = [];

  for (const page of readablePages) {
    nodesById.set(`page:${page.id}`, {
      id: `page:${page.id}`,
      type: 'WIKI_PAGE',
      label: page.title,
      slug: page.slug,
      boardId: page.boardId,
    });
  }

  const canReadBoard = (boardId: string) =>
    ctx.wsRole === WorkspaceRole.OWNER || ctx.boardMembershipsByBoardId.has(boardId);

  for (const doc of documents) {
    if (!canReadBoard(doc.boardId)) continue;
    nodesById.set(`doc:${doc.id}`, {
      id: `doc:${doc.id}`,
      type: 'DOCUMENT',
      label: doc.fileName,
      boardId: doc.boardId,
    });
  }

  for (const link of links) {
    const sourceNodeId = `page:${link.sourcePageId}`;
    if (!nodesById.has(sourceNodeId)) continue;

    if (link.linkType === WikiLinkType.WIKI_PAGE && link.targetPageId) {
      if (!readablePageIds.has(link.targetPageId)) continue;
      edges.push({
        id: link.id,
        source: sourceNodeId,
        target: `page:${link.targetPageId}`,
        linkType: WikiLinkType.WIKI_PAGE,
      });
    } else if (link.linkType === WikiLinkType.CARD && link.targetCard) {
      if (link.targetCard.deletedAt !== null || !canReadBoard(link.targetCard.boardId)) continue;
      const targetNodeId = `card:${link.targetCard.id}`;
      if (!nodesById.has(targetNodeId)) {
        nodesById.set(targetNodeId, {
          id: targetNodeId,
          type: 'CARD',
          label: `${link.targetCard.cardKey}: ${link.targetCard.title}`,
          cardKey: link.targetCard.cardKey,
          boardId: link.targetCard.boardId,
        });
      }
      edges.push({
        id: link.id,
        source: sourceNodeId,
        target: targetNodeId,
        linkType: WikiLinkType.CARD,
      });
    } else if (link.linkType === WikiLinkType.GITHUB_PR && link.targetPrUrl) {
      const targetNodeId = `pr:${link.targetPrUrl}`;
      if (!nodesById.has(targetNodeId)) {
        nodesById.set(targetNodeId, {
          id: targetNodeId,
          type: 'GITHUB_PR',
          label: link.targetPrUrl.replace(/^https:\/\/github\.com\//, ''),
          url: link.targetPrUrl,
        });
      }
      edges.push({
        id: link.id,
        source: sourceNodeId,
        target: targetNodeId,
        linkType: WikiLinkType.GITHUB_PR,
      });
    }
  }

  return {
    nodes: Array.from(nodesById.values()),
    edges,
  };
}

const MAX_SEED_RETRIES = 2;

export async function seedWikiStructure(userId: string, workspaceId: string, attempt = 0) {
  await requireWritableWorkspace(userId, workspaceId);

  try {
    return await prisma.$transaction(async (tx) => {
      const slugs = STARTER_WIKI_PAGES.map((page) => page.slug);
      const existingPages = await tx.wikiPage.findMany({
        where: {
          workspaceId,
          boardId: null,
          deletedAt: null,
          slug: { in: slugs },
        },
        select: wikiPageSummarySelect,
      });

      const existingSlugs = new Set(existingPages.map((page) => page.slug));
      const createdPages = [];

      for (const starter of STARTER_WIKI_PAGES) {
        if (existingSlugs.has(starter.slug)) continue;

        const created = await tx.wikiPage.create({
          data: {
            workspaceId,
            boardId: null,
            slug: starter.slug,
            title: starter.title,
            contentMarkdown: starter.contentMarkdown,
            visibility: WikiVisibility.WORKSPACE,
            isPinned: starter.isPinned,
            version: 1,
            createdBy: userId,
            updatedBy: userId,
          },
          select: wikiPageSummarySelect,
        });

        await tx.wikiPageVersion.create({
          data: {
            pageId: created.id,
            version: 1,
            title: starter.title,
            contentMarkdown: starter.contentMarkdown,
            editedBy: userId,
          },
        });

        createdPages.push(created);
      }

      const allStarterPages = [...existingPages, ...createdPages];
      for (const page of allStarterPages) {
        const full = await tx.wikiPage.findUnique({
          where: { id: page.id },
          select: { contentMarkdown: true },
        });
        if (full) {
          await syncWikiLinksInTx(tx, {
            sourcePageId: page.id,
            workspaceId,
            boardId: null,
            contentMarkdown: full.contentMarkdown,
          });
        }
      }

      return {
        created: createdPages.length,
        existing: existingPages.length,
        pages: allStarterPages,
      };
    });
  } catch (error) {
    if (isSlugUniqueConstraintError(error) && attempt < MAX_SEED_RETRIES) {
      return seedWikiStructure(userId, workspaceId, attempt + 1);
    }
    throw error;
  }
}
