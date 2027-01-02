import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoardRole, WikiVisibility, WorkspaceRole } from '@prisma/client';
import { slugifyWikiTitle } from '../src/modules/wiki/dto/wiki.schema.js';
import {
  canManageWikiPage,
  canReadWikiPage,
  canWriteWikiPage,
  type UserWikiContext,
  type WikiPageAccessTarget,
} from '../src/modules/wiki/services/wiki-rbac.service.js';
import { extractWikiLinkTokens } from '../src/modules/wiki/utils/wiki-links.util.js';

describe('wiki-links.util', () => {
  it('extracts unique wiki slugs, card keys, and GitHub PR URLs while ignoring fenced code blocks', () => {
    const markdown = [
      'See [[Architecture-API]] and [[architecture-api]] and [[overview]].',
      'Linked work: #CARD-001, #NEX-12, and #CARD-001.',
      'PRs: https://github.com/NEXORA-UIT/be/pull/39 and https://github.com/NEXORA-UIT/be/pull/39',
      '```md',
      'Ignored [[fake-slug]] #CARD-999 https://github.com/NEXORA-UIT/be/pull/999',
      '```',
    ].join('\n');

    const tokens = extractWikiLinkTokens(markdown);
    assert.deepEqual(tokens.pageSlugs, ['architecture-api', 'overview']);
    assert.deepEqual(tokens.cardKeys, ['CARD-001', 'NEX-12']);
    assert.deepEqual(tokens.prUrls, ['https://github.com/NEXORA-UIT/be/pull/39']);
  });
});

describe('slugifyWikiTitle', () => {
  it('converts Vietnamese/Unicode and punctuated titles into lowercase kebab-case', () => {
    assert.equal(slugifyWikiTitle('Architecture & API'), 'architecture-api');
    assert.equal(slugifyWikiTitle('Hướng dẫn Onboarding Đợt 1'), 'huong-dan-onboarding-dot-1');
    assert.equal(slugifyWikiTitle('!!!'), 'page');
  });
});

describe('wiki-rbac.service', () => {
  const wsId = '11111111-1111-4111-8111-111111111111';
  const boardA = '22222222-2222-4222-8222-222222222222';
  const boardB = '33333333-3333-4333-8333-333333333333';
  const creatorId = '44444444-4444-4444-8444-444444444444';
  const allowedUserId = '55555555-5555-4555-8555-555555555555';
  const outsiderId = '66666666-6666-4666-8666-666666666666';

  const makeCtx = (
    userId: string,
    wsRole: WorkspaceRole,
    boards: Array<{ boardId: string; role: BoardRole; functionalRole: string | null }> = [],
  ): UserWikiContext => ({
    userId,
    workspaceId: wsId,
    wsRole,
    boardMembershipsByBoardId: new Map(boards.map((b) => [b.boardId, b])),
    functionalRolesInWorkspace: new Set(
      boards.map((b) => b.functionalRole).filter((r): r is string => Boolean(r)),
    ),
  });

  const makePage = (overrides: Partial<WikiPageAccessTarget>): WikiPageAccessTarget => ({
    workspaceId: wsId,
    boardId: null,
    visibility: WikiVisibility.WORKSPACE,
    allowedUserIds: [],
    allowedFunctionalRoles: [],
    createdBy: creatorId,
    ...overrides,
  });

  it('allows all workspace members to read WORKSPACE pages', () => {
    const page = makePage({ visibility: WikiVisibility.WORKSPACE });
    assert.equal(canReadWikiPage(page, makeCtx(outsiderId, WorkspaceRole.MEMBER)), true);
    assert.equal(canWriteWikiPage(page, makeCtx(outsiderId, WorkspaceRole.MEMBER)), false);
    assert.equal(canManageWikiPage(page, makeCtx(outsiderId, WorkspaceRole.OWNER)), true);
  });

  it('restricts BOARD pages to OWNER and members of that board', () => {
    const page = makePage({ boardId: boardA, visibility: WikiVisibility.BOARD });
    assert.equal(canReadWikiPage(page, makeCtx(outsiderId, WorkspaceRole.OWNER)), true);
    assert.equal(
      canReadWikiPage(
        page,
        makeCtx(outsiderId, WorkspaceRole.MEMBER, [
          { boardId: boardA, role: BoardRole.MEMBER, functionalRole: 'BE_DEV' },
        ]),
      ),
      true,
    );
    assert.equal(
      canReadWikiPage(
        page,
        makeCtx(outsiderId, WorkspaceRole.MEMBER, [
          { boardId: boardB, role: BoardRole.PM, functionalRole: 'PM' },
        ]),
      ),
      false,
    );
    assert.equal(
      canManageWikiPage(
        page,
        makeCtx(outsiderId, WorkspaceRole.MEMBER, [
          { boardId: boardA, role: BoardRole.PM, functionalRole: 'PM' },
        ]),
      ),
      true,
    );
  });

  it('restricts RESTRICTED pages to OWNER, creator, allowedUserIds, or matching functionalRole', () => {
    const page = makePage({
      boardId: boardA,
      visibility: WikiVisibility.RESTRICTED,
      allowedUserIds: [allowedUserId],
      allowedFunctionalRoles: ['QA_TESTER'],
    });

    assert.equal(canReadWikiPage(page, makeCtx(outsiderId, WorkspaceRole.OWNER)), true);
    assert.equal(canReadWikiPage(page, makeCtx(creatorId, WorkspaceRole.MEMBER)), true);
    assert.equal(canReadWikiPage(page, makeCtx(allowedUserId, WorkspaceRole.MEMBER)), true);
    assert.equal(
      canReadWikiPage(
        page,
        makeCtx(outsiderId, WorkspaceRole.MEMBER, [
          { boardId: boardA, role: BoardRole.MEMBER, functionalRole: 'QA_TESTER' },
        ]),
      ),
      true,
    );
    // QA_TESTER on another board must NOT unlock boardA restricted page
    assert.equal(
      canReadWikiPage(
        page,
        makeCtx(outsiderId, WorkspaceRole.MEMBER, [
          { boardId: boardB, role: BoardRole.MEMBER, functionalRole: 'QA_TESTER' },
        ]),
      ),
      false,
    );
  });
});
