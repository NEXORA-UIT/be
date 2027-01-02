import { WorkspaceRole } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireWorkspaceAccess } from '../../../shared/authorization/access.service.js';
import { canReadWikiPage, loadUserWikiContext } from './wiki-rbac.service.js';

export interface WikiRagScope {
  workspaceId: string;
  userId: string;
  isWorkspaceOwner: boolean;
  accessibleBoardIds: string[];
  functionalRoles: string[];
  accessibleWikiPageIds: string[];
  pageId?: string;
  boardId?: string;
}

export interface WikiRagCitation {
  type?: 'WIKI_PAGE' | 'DOCUMENT' | 'CARD';
  pageId?: string;
  boardId?: string;
  title?: string;
  slug?: string;
  snippet?: string;
  score?: number;
}

export interface WikiRagQueryResult {
  answer: string;
  citations: WikiRagCitation[];
  graphContext: Array<{ type: string; id: string; title: string; slug?: string | null; snippet?: string }>;
  scope: Pick<WikiRagScope, 'workspaceId' | 'accessibleBoardIds' | 'accessibleWikiPageIds'>;
}

/**
 * Computes the caller's exact RBAC read scope for RAG / Copilot queries.
 * Throws 404/403 if an explicitly requested `pageId` or `boardId` is outside scope.
 */
export async function buildUserRagScope(
  userId: string,
  workspaceId: string,
  requested?: { pageId?: string; boardId?: string },
): Promise<WikiRagScope> {
  const access = await requireWorkspaceAccess(userId, workspaceId);
  const ctx = await loadUserWikiContext(userId, workspaceId, access.role);
  const isWorkspaceOwner = access.role === WorkspaceRole.OWNER;

  const [boards, wikiPages] = await Promise.all([
    prisma.board.findMany({
      where: { workspaceId },
      select: { id: true },
    }),
    prisma.wikiPage.findMany({
      where: { workspaceId, deletedAt: null },
      select: {
        id: true,
        workspaceId: true,
        boardId: true,
        visibility: true,
        allowedUserIds: true,
        allowedFunctionalRoles: true,
        createdBy: true,
      },
    }),
  ]);

  const accessibleBoardIds = isWorkspaceOwner
    ? boards.map((b) => b.id)
    : boards.filter((b) => ctx.boardMembershipsByBoardId.has(b.id)).map((b) => b.id);
  const accessibleBoardSet = new Set(accessibleBoardIds);

  const accessibleWikiPageIds = wikiPages
    .filter((page) => canReadWikiPage(page, ctx))
    .map((page) => page.id);
  const accessibleWikiPageSet = new Set(accessibleWikiPageIds);

  if (requested?.boardId) {
    const boardExists = boards.some((b) => b.id === requested.boardId);
    if (!boardExists) throw accessErrors.notFound('Board');
    if (!isWorkspaceOwner && !accessibleBoardSet.has(requested.boardId)) {
      throw accessErrors.forbidden();
    }
  }

  if (requested?.pageId) {
    const targetPage = wikiPages.find((p) => p.id === requested.pageId);
    if (!targetPage) throw accessErrors.notFound('Wiki page');
    if (!accessibleWikiPageSet.has(targetPage.id)) {
      throw accessErrors.forbidden();
    }
  }

  return {
    workspaceId,
    userId,
    isWorkspaceOwner,
    accessibleBoardIds,
    functionalRoles: Array.from(ctx.functionalRolesInWorkspace),
    accessibleWikiPageIds,
    ...(requested?.pageId ? { pageId: requested.pageId } : {}),
    ...(requested?.boardId ? { boardId: requested.boardId } : {}),
  };
}

/**
 * Defense-in-depth citation filter ensuring no restricted page or inaccessible
 * board citation can ever leak back from the AI service response.
 */
export function filterCitationsByScope(
  citations: WikiRagCitation[],
  scope: WikiRagScope,
): WikiRagCitation[] {
  const allowedPages = new Set(scope.accessibleWikiPageIds);
  const allowedBoards = new Set(scope.accessibleBoardIds);

  return citations.filter((citation) => {
    if (citation.pageId && !allowedPages.has(citation.pageId)) {
      return false;
    }
    if (citation.boardId && !scope.isWorkspaceOwner && !allowedBoards.has(citation.boardId)) {
      return false;
    }
    return true;
  });
}

export async function queryWikiRagWithScope(
  userId: string,
  workspaceId: string,
  input: {
    question: string;
    pageId?: string;
    boardId?: string;
    topK?: number;
  },
): Promise<WikiRagQueryResult> {
  const scope = await buildUserRagScope(userId, workspaceId, {
    pageId: input.pageId,
    boardId: input.boardId,
  });

  const aiServiceUrl = process.env.AI_SERVICE_URL?.trim();
  const serviceKey = process.env.AI_SERVICE_API_KEY?.trim();
  const internalKey = process.env.INTERNAL_SERVICE_KEY?.trim() || process.env.AI_INTERNAL_SECRET?.trim() || '';

  if (aiServiceUrl) {
    try {
    const response = await fetch(`${aiServiceUrl.replace(/\/+$/, '')}/api/v1/wiki/rag/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(serviceKey ? { Authorization: `Bearer ${serviceKey}` } : internalKey ? { 'X-Internal-Service-Key': internalKey } : {}),
      },
      body: JSON.stringify({
        question: input.question,
        scope,
        topK: input.topK ?? 6,
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        answer?: string;
        citations?: WikiRagCitation[];
        graph_context?: WikiRagQueryResult['graphContext'];
        data?: { answer?: string; citations?: WikiRagCitation[]; graph_context?: WikiRagQueryResult['graphContext'] };
      };
      const answer = payload.data?.answer ?? payload.answer ?? '';
      const rawCitations = payload.data?.citations ?? payload.citations ?? [];
      return {
        answer,
        citations: filterCitationsByScope(rawCitations, scope),
        graphContext: payload.data?.graph_context ?? payload.graph_context ?? [],
        scope: {
          workspaceId: scope.workspaceId,
          accessibleBoardIds: scope.accessibleBoardIds,
          accessibleWikiPageIds: scope.accessibleWikiPageIds,
        },
      };
    }
    throw new AppError(502, 'AI_SERVICE_ERROR', `AI search service returned HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'AI_SERVICE_UNAVAILABLE', 'AI search service is unavailable');
    }
  }

  return {
    answer:
      'AI search service is currently unavailable. Please retry once the AI service is online.',
    citations: [],
    graphContext: [],
    scope: {
      workspaceId: scope.workspaceId,
      accessibleBoardIds: scope.accessibleBoardIds,
      accessibleWikiPageIds: scope.accessibleWikiPageIds,
    },
  };
}
