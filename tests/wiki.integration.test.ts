import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { BoardRole, ListStatusGroup, WikiLinkType, WikiVisibility, WorkspaceRole } from '@prisma/client';
import { prisma } from '../src/infrastructure/database/prisma.js';
import { closeQueues } from '../src/infrastructure/queue/queue.client.js';
import {
  createWikiPage,
  getWikiGraph,
  getWikiPageById,
  getWikiTree,
  listWikiPageVersions,
  listWikiTrash,
  restoreWikiPage,
  rollbackWikiPage,
  seedWikiStructure,
  softDeleteWikiPage,
  updateWikiPage,
} from '../src/modules/wiki/services/wiki.service.js';

describe('wiki.service integration (real PostgreSQL)', () => {
  const suffix = randomUUID().slice(0, 8);
  let workspaceId = '';
  let boardAId = '';
  let boardBId = '';
  let listAId = '';
  let cardAId = '';
  let ownerId = '';
  let memberAId = ''; // Board A member (QA_TESTER)
  let memberBId = ''; // Board B member (BE_DEV)

  before(async () => {
    const [owner, memberA, memberB] = await Promise.all([
      prisma.user.create({
        data: { email: `wiki-owner-${suffix}@test.local`, fullName: 'Wiki Owner' },
      }),
      prisma.user.create({
        data: { email: `wiki-a-${suffix}@test.local`, fullName: 'Wiki Member A' },
      }),
      prisma.user.create({
        data: { email: `wiki-b-${suffix}@test.local`, fullName: 'Wiki Member B' },
      }),
    ]);
    ownerId = owner.id;
    memberAId = memberA.id;
    memberBId = memberB.id;

    const ws = await prisma.workspace.create({
      data: { name: `Wiki Test WS ${suffix}` },
    });
    workspaceId = ws.id;

    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId, userId: ownerId, role: WorkspaceRole.OWNER },
        { workspaceId, userId: memberAId, role: WorkspaceRole.MEMBER },
        { workspaceId, userId: memberBId, role: WorkspaceRole.MEMBER },
      ],
    });

    const [boardA, boardB] = await Promise.all([
      prisma.board.create({ data: { workspaceId, name: 'Board Alpha' } }),
      prisma.board.create({ data: { workspaceId, name: 'Board Beta' } }),
    ]);
    boardAId = boardA.id;
    boardBId = boardB.id;

    await prisma.boardMembership.createMany({
      data: [
        { boardId: boardAId, userId: memberAId, role: BoardRole.MEMBER, functionalRole: 'QA_TESTER' },
        { boardId: boardBId, userId: memberBId, role: BoardRole.MEMBER, functionalRole: 'BE_DEV' },
      ],
    });

    const listA = await prisma.list.create({
      data: { boardId: boardAId, name: 'To Do', statusGroup: ListStatusGroup.TODO, position: 1 },
    });
    listAId = listA.id;

    const cardA = await prisma.card.create({
      data: {
        boardId: boardAId,
        listId: listAId,
        cardKey: 'CARD-001',
        title: 'Build Living Wiki',
        position: 1,
      },
    });
    cardAId = cardA.id;
  });

  after(async () => {
    await closeQueues();
    if (workspaceId) {
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
    const userIds = [ownerId, memberAId, memberBId].filter(Boolean);
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('seeds starter wiki structure idempotently', async () => {
    const first = await seedWikiStructure(ownerId, workspaceId);
    assert.equal(first.created, 5);
    assert.equal(first.existing, 0);

    const second = await seedWikiStructure(ownerId, workspaceId);
    assert.equal(second.created, 0);
    assert.equal(second.existing, 5);

    const tree = await getWikiTree(memberBId, workspaceId, { includeTrash: false });
    assert.equal(tree.workspacePages.length, 5);
  });

  it('enforces CRUD, OCC version checks, bi-directional WikiLink sync, and rollback', async () => {
    const created = await createWikiPage(ownerId, workspaceId, {
      title: 'Release Checklist',
      boardId: boardAId,
      visibility: WikiVisibility.BOARD,
      contentMarkdown:
        'See [[architecture-api]], #CARD-001, and https://github.com/NEXORA-UIT/be/pull/39',
    });
    assert.equal(created.slug, 'release-checklist');
    assert.equal(created.version, 1);

    const detail = await getWikiPageById(memberAId, workspaceId, created.id);
    assert.equal(detail.outgoingLinks.length, 3);
    assert.ok(detail.outgoingLinks.some((l) => l.linkType === WikiLinkType.WIKI_PAGE));
    assert.ok(
      detail.outgoingLinks.some(
        (l) => l.linkType === WikiLinkType.CARD && l.targetCardId === cardAId,
      ),
    );
    assert.ok(detail.outgoingLinks.some((l) => l.linkType === WikiLinkType.GITHUB_PR));

    // Stale OCC version must return 409
    await assert.rejects(
      () =>
        updateWikiPage(ownerId, workspaceId, created.id, {
          version: 99,
          title: 'Stale Write',
        }),
      (err: any) => err?.status === 409,
    );

    // Current version increments to v2 and removes stale links
    const updated = await updateWikiPage(ownerId, workspaceId, created.id, {
      version: 1,
      title: 'Release Checklist v2',
      contentMarkdown: 'Updated content without links.',
    });
    assert.equal(updated.version, 2);

    const detailAfterEdit = await getWikiPageById(ownerId, workspaceId, created.id);
    assert.equal(detailAfterEdit.outgoingLinks.length, 0);

    // Rollback to v1 creates v3 without deleting v1/v2 and re-syncs links
    const rolledBack = await rollbackWikiPage(ownerId, workspaceId, created.id, {
      targetVersion: 1,
    });
    assert.equal(rolledBack.version, 3);
    assert.equal(rolledBack.title, 'Release Checklist');

    const versions = await listWikiPageVersions(ownerId, workspaceId, created.id);
    assert.deepEqual(
      versions.map((v) => v.version),
      [3, 2, 1],
    );

    const detailAfterRollback = await getWikiPageById(ownerId, workspaceId, created.id);
    assert.equal(detailAfterRollback.outgoingLinks.length, 3);

    // Concurrent OCC updates with the same version: exactly 1 succeeds, 1 fails with 409
    const concurrentResults = await Promise.allSettled([
      updateWikiPage(ownerId, workspaceId, created.id, {
        version: 3,
        title: 'Concurrent Winner A',
      }),
      updateWikiPage(ownerId, workspaceId, created.id, {
        version: 3,
        title: 'Concurrent Winner B',
      }),
    ]);
    const fulfilled = concurrentResults.filter((r) => r.status === 'fulfilled');
    const rejected = concurrentResults.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0] as PromiseRejectedResult).reason?.status, 409);

    // Member B (only in Board B, not Board A) MUST NOT see Board A page in tree, graph, page detail, or versions
    const memberBTree = await getWikiTree(memberBId, workspaceId, { includeTrash: false });
    assert.equal(
      memberBTree.boardSpaces.some((s) => s.boardId === boardAId),
      false,
    );
    assert.equal(
      memberBTree.boardSpaces.find((s) => s.boardId === boardBId)?.pages.length,
      0,
    );

    const memberBGraph = await getWikiGraph(memberBId, workspaceId);
    assert.equal(
      memberBGraph.nodes.some((n) => n.id === `page:${created.id}`),
      false,
    );

    await assert.rejects(
      () => getWikiPageById(memberBId, workspaceId, created.id),
      (err: any) => err?.status === 403,
    );
    await assert.rejects(
      () => listWikiPageVersions(memberBId, workspaceId, created.id),
      (err: any) => err?.status === 403,
    );

    // Restricted page visible to QA_TESTER in Board A but hidden from Member B
    const restricted = await createWikiPage(ownerId, workspaceId, {
      title: 'QA Security Audit',
      boardId: boardAId,
      visibility: WikiVisibility.RESTRICTED,
      allowedFunctionalRoles: ['QA_TESTER'],
    });
    const qaRead = await getWikiPageById(memberAId, workspaceId, restricted.id);
    assert.equal(qaRead.id, restricted.id);
    await assert.rejects(
      () => getWikiPageById(memberBId, workspaceId, restricted.id),
      (err: any) => err?.status === 403,
    );

    // Soft-delete frees slug for recreate; restore conflicts with 409
    await softDeleteWikiPage(ownerId, workspaceId, created.id);
    const trash = await listWikiTrash(ownerId, workspaceId);
    assert.ok(trash.some((p) => p.id === created.id));

    const replacement = await createWikiPage(ownerId, workspaceId, {
      title: 'Release Checklist',
      boardId: boardAId,
      visibility: WikiVisibility.BOARD,
    });
    assert.equal(replacement.slug, 'release-checklist');

    await assert.rejects(
      () => restoreWikiPage(ownerId, workspaceId, created.id),
      (err: any) => err?.status === 409,
    );

    await softDeleteWikiPage(ownerId, workspaceId, replacement.id);
    const restored = await restoreWikiPage(ownerId, workspaceId, created.id);
    assert.equal(restored.deletedAt, null);
  });
});
