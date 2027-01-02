import { BoardRole, WikiVisibility, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';

export type BoardMembershipLite = {
  boardId: string;
  role: BoardRole;
  functionalRole: string | null;
};

export type UserWikiContext = {
  userId: string;
  workspaceId: string;
  wsRole: WorkspaceRole;
  boardMembershipsByBoardId: Map<string, BoardMembershipLite>;
  functionalRolesInWorkspace: Set<string>;
};

export type WikiPageAccessTarget = {
  workspaceId: string;
  boardId: string | null;
  visibility: WikiVisibility;
  allowedUserIds: string[];
  allowedFunctionalRoles: string[];
  createdBy: string;
};

export async function loadUserWikiContext(
  userId: string,
  workspaceId: string,
  wsRole: WorkspaceRole,
): Promise<UserWikiContext> {
  const boardMemberships = await prisma.boardMembership.findMany({
    where: {
      userId,
      board: { workspaceId },
    },
    select: {
      boardId: true,
      role: true,
      functionalRole: true,
    },
  });

  const boardMembershipsByBoardId = new Map<string, BoardMembershipLite>();
  const functionalRolesInWorkspace = new Set<string>();

  for (const membership of boardMemberships) {
    boardMembershipsByBoardId.set(membership.boardId, membership);
    if (membership.functionalRole) {
      functionalRolesInWorkspace.add(membership.functionalRole);
    }
  }

  return {
    userId,
    workspaceId,
    wsRole,
    boardMembershipsByBoardId,
    functionalRolesInWorkspace,
  };
}

export function canReadWikiPage(page: WikiPageAccessTarget, ctx: UserWikiContext): boolean {
  if (page.workspaceId !== ctx.workspaceId) return false;
  if (ctx.wsRole === WorkspaceRole.OWNER) return true;

  if (page.visibility === WikiVisibility.WORKSPACE) {
    return true;
  }

  if (page.visibility === WikiVisibility.BOARD) {
    if (!page.boardId) return true;
    return ctx.boardMembershipsByBoardId.has(page.boardId);
  }

  // RESTRICTED visibility
  if (page.createdBy === ctx.userId) return true;
  const normalizedUserId = ctx.userId.toLowerCase();
  if (page.allowedUserIds.some((id) => id.toLowerCase() === normalizedUserId)) {
    return true;
  }

  if (page.allowedFunctionalRoles.length > 0) {
    if (page.boardId) {
      const boardMembership = ctx.boardMembershipsByBoardId.get(page.boardId);
      if (
        boardMembership?.functionalRole &&
        page.allowedFunctionalRoles.includes(boardMembership.functionalRole)
      ) {
        return true;
      }
    } else {
      for (const role of page.allowedFunctionalRoles) {
        if (ctx.functionalRolesInWorkspace.has(role)) return true;
      }
    }
  }

  return false;
}

export function canManageWikiPage(page: WikiPageAccessTarget, ctx: UserWikiContext): boolean {
  if (page.workspaceId !== ctx.workspaceId) return false;
  if (ctx.wsRole === WorkspaceRole.OWNER) return true;
  if (page.boardId) {
    return ctx.boardMembershipsByBoardId.get(page.boardId)?.role === BoardRole.PM;
  }
  return false;
}

export function canWriteWikiPage(page: WikiPageAccessTarget, ctx: UserWikiContext): boolean {
  if (canManageWikiPage(page, ctx)) return true;
  return page.createdBy === ctx.userId && canReadWikiPage(page, ctx);
}
