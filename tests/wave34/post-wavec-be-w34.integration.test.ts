import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  AiActionType,
  AiProposalStatus,
  BoardRole,
  UserStatus,
  WorkspaceRole,
} from '@prisma/client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { attachmentStorage } from '../../src/infrastructure/storage/attachment-storage.js';
import type { ObjectStorage } from '../../src/infrastructure/storage/object-storage.js';
import { decideProposal } from '../../src/modules/ai/services/ai-proposal.service.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { createBoardSchema, updateBoardSchema } from '../../src/modules/boards/dto/board.schema.js';
import {
  createBoard,
  deleteArchivedBoard,
} from '../../src/modules/boards/services/board.service.js';
import {
  detectBoardMediaMimeType,
  MAX_BOARD_MEDIA_BYTES,
} from '../../src/modules/boards/services/board-media.service.js';
import {
  createCard,
  getCard,
  listBoardCards,
} from '../../src/modules/cards/services/card.service.js';
import { retryPendingObjectCleanups } from '../../src/modules/collaboration/services/collaboration.service.js';
import {
  convertUserQuickNoteToCard,
  createUserQuickNote,
} from '../../src/modules/quick-notes/services/quick-note.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const VALID_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const FAKE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

function createMemoryStorage() {
  const deletedKeys: string[] = [];
  const storage: ObjectStorage = {
    async put(_content, { storageKey }) {
      return storageKey;
    },
    async get() {
      return VALID_PNG;
    },
    async delete(storageKey) {
      deletedKeys.push(storageKey);
    },
  };
  return { storage, deletedKeys };
}

describe('Post-Wave C BE Wave 3/4 (#31)', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const storageKeysToClean: string[] = [];
  let server: Server;
  let baseUrl = '';

  before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const key of storageKeysToClean) {
      await prisma.pendingObjectCleanup.deleteMany({ where: { storageKey: key } });
      await attachmentStorage.delete(key).catch(() => undefined);
    }
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  async function createUser(prefix: string, status: UserStatus = UserStatus.ACTIVE) {
    const user = await prisma.user.create({
      data: {
        email: `${prefix}-${randomUUID()}@nexora.test`,
        fullName: prefix,
        status,
        passwordHash: 'hash',
      },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, accessToken: tokens.accessToken };
  }

  async function createFixture() {
    const owner = await createUser('w34-owner');
    const member = await createUser('w34-member');
    const workspace = await createWorkspace(owner.user.id, { name: `W34-${randomUUID()}` });
    workspaceIds.push(workspace.id);
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: WorkspaceRole.MEMBER },
    });
    const board = await createBoard(owner.user.id, workspace.id, { name: `B34-${randomUUID()}` });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: BoardRole.MEMBER },
    });
    const todoList = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'TODO' },
    });
    return { owner, member, workspace, board, todoList };
  }

  async function createProposal(
    boardId: string,
    requestedBy: string,
    actionType: AiActionType,
    payloadJson: Record<string, unknown>,
  ) {
    return prisma.aiProposal.create({
      data: {
        boardId,
        requestedBy,
        actionType,
        status: AiProposalStatus.PENDING,
        summary: `Test ${actionType}`,
        payloadJson: payloadJson as never,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });
  }

  describe('Wave 3: Domain guards', () => {
    it('validates coverUrl and backgroundUrl rejecting javascript:/data: schemes', () => {
      assert.equal(
        createBoardSchema.safeParse({
          name: 'Valid Board',
          coverUrl: 'https://cdn.example.com/cover.png',
          backgroundUrl:
            '/api/v1/boards/11111111-1111-1111-1111-111111111111/background/22222222-2222-2222-2222-222222222222',
          backgroundPreset: 'aurora',
        }).success,
        true,
      );
      assert.equal(
        updateBoardSchema.safeParse({ coverUrl: 'http://localhost:3000/cover.png' }).success,
        true,
      );
      assert.equal(updateBoardSchema.safeParse({ coverUrl: 'javascript:alert(1)' }).success, false);
      assert.equal(
        updateBoardSchema.safeParse({ backgroundUrl: 'data:text/html,<script>alert(1)</script>' })
          .success,
        false,
      );
      assert.equal(
        updateBoardSchema.safeParse({ backgroundPreset: 'unknown-preset' }).success,
        false,
      );
    });

    it('strips Markdown prefixes when converting QuickNote to Card', async () => {
      const { owner, board, todoList } = await createFixture();
      const cases = [
        { content: '# Tiêu đề chính\nChi tiết bên dưới', expected: 'Tiêu đề chính' },
        { content: '- [ ] Việc cần làm\nMô tả', expected: 'Việc cần làm' },
        { content: '- [x] Đã xong', expected: 'Đã xong' },
        { content: '> Ghi chú quan trọng', expected: 'Ghi chú quan trọng' },
      ];
      for (const tc of cases) {
        const note = await createUserQuickNote(owner.user.id, { content: tc.content });
        const converted = await convertUserQuickNoteToCard(owner.user.id, note.id, {
          boardId: board.id,
          listId: todoList.id,
        });
        assert.equal(converted.card.title, tc.expected);
      }
    });

    it('syncs getCard response fields with listBoardCards', async () => {
      const { owner, member, board, todoList } = await createFixture();
      const created = await createCard(owner.user.id, todoList.id, { title: 'Sync test card' });
      const label = await prisma.label.create({
        data: { boardId: board.id, name: 'Backend', color: '#3b82f6' },
      });
      await prisma.cardAssignment.create({
        data: { cardId: created.id, userId: member.user.id },
      });
      await prisma.cardLabel.create({
        data: { cardId: created.id, labelId: label.id },
      });
      await prisma.comment.create({
        data: { cardId: created.id, userId: owner.user.id, content: 'Active comment' },
      });
      await prisma.comment.create({
        data: {
          cardId: created.id,
          userId: owner.user.id,
          content: 'Deleted comment',
          deletedAt: new Date(),
        },
      });
      await prisma.attachment.create({
        data: {
          cardId: created.id,
          userId: owner.user.id,
          fileName: 'spec.txt',
          fileUrl: '/attachments/spec.txt',
          fileSize: 10,
          mimeType: 'text/plain',
          storageKey: randomUUID(),
        },
      });

      const listRes = await listBoardCards(owner.user.id, board.id, {});
      const fromList = listRes.data.find((c) => c.id === created.id);
      const fromGet = await getCard(owner.user.id, created.id);

      assert.ok(fromList);
      assert.deepEqual(fromGet.assigneeIds, [member.user.id]);
      assert.deepEqual(fromGet.assigneeIds, fromList.assigneeIds);
      assert.deepEqual(fromGet.labels, fromList.labels);
      assert.equal(fromGet.commentsCount, 1);
      assert.equal(fromGet.commentsCount, fromList.commentsCount);
      assert.equal(fromGet.attachmentsCount, 1);
      assert.equal(fromGet.attachmentsCount, fromList.attachmentsCount);
    });

    it('enforces 20k description, date order, active user, task limit, and sends CARD_ASSIGNED notification on approved AI proposals', async () => {
      const { owner, member, workspace, board, todoList } = await createFixture();
      const locked = await createUser('w34-locked', UserStatus.LOCKED);
      await prisma.workspaceMembership.create({
        data: { workspaceId: workspace.id, userId: locked.user.id, role: WorkspaceRole.MEMBER },
      });
      await prisma.boardMembership.create({
        data: { boardId: board.id, userId: locked.user.id, role: BoardRole.MEMBER },
      });

      // 15,000 char description allowed & sends CARD_ASSIGNED notification
      const pCreateOk = await createProposal(board.id, owner.user.id, AiActionType.CREATE_CARD, {
        listId: todoList.id,
        title: 'AI Card 20k',
        description: 'a'.repeat(15_000),
        assigneeIds: [member.user.id],
      });
      const createRes = await decideProposal(owner.user.id, board.id, pCreateOk.id, {
        decision: 'APPROVE',
      });
      const createdCardId = (createRes.result as { card: { id: string } }).card.id;

      const notif = await prisma.notification.findFirst({
        where: { userId: member.user.id, cardId: createdCardId, type: 'CARD_ASSIGNED' },
      });
      assert.ok(notif);

      // 20,001 char description rejected
      const pDescTooLong = await createProposal(board.id, owner.user.id, AiActionType.CREATE_CARD, {
        listId: todoList.id,
        title: 'Too long',
        description: 'a'.repeat(20_001),
      });
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, pDescTooLong.id, { decision: 'APPROVE' }),
        (err: unknown) => (err as { status?: number }).status === 400,
      );

      // startDate > dueDate rejected on CREATE_CARD
      const pBadDate = await createProposal(board.id, owner.user.id, AiActionType.CREATE_CARD, {
        listId: todoList.id,
        title: 'Bad dates',
        startDate: '2026-12-31',
        dueDate: '2026-12-01',
      });
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, pBadDate.id, { decision: 'APPROVE' }),
        (err: unknown) => (err as { status?: number }).status === 400,
      );

      // Inactive assignee rejected
      const pInactive = await createProposal(board.id, owner.user.id, AiActionType.CREATE_CARD, {
        listId: todoList.id,
        title: 'Inactive assignee',
        assigneeIds: [locked.user.id],
      });
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, pInactive.id, { decision: 'APPROVE' }),
        (err: unknown) => (err as { status?: number }).status === 400,
      );

      // startDate > dueDate rejected on RESCHEDULE_CARD
      const pBadResched = await createProposal(
        board.id,
        owner.user.id,
        AiActionType.RESCHEDULE_CARD,
        {
          cardId: createdCardId,
          startDate: '2026-12-20',
          dueDate: '2026-12-10',
        },
      );
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, pBadResched.id, { decision: 'APPROVE' }),
        (err: unknown) => (err as { status?: number }).status === 400,
      );

      // MAX_TASKS_PER_CARD (50) enforced on BREAKDOWN_CARD_TASKS
      await prisma.task.createMany({
        data: Array.from({ length: 49 }, (_, i) => ({
          cardId: createdCardId,
          title: `Task ${i + 1}`,
          position: i + 1,
        })),
      });
      const pTaskLimit = await createProposal(
        board.id,
        owner.user.id,
        AiActionType.BREAKDOWN_CARD_TASKS,
        {
          cardId: createdCardId,
          tasks: ['Overflow 1', 'Overflow 2'],
        },
      );
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, pTaskLimit.id, { decision: 'APPROVE' }),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'TASK_LIMIT_REACHED',
      );
    });
  });

  describe('Wave 4: Board Cover & Canvas Background (D14)', () => {
    it('detects PNG, JPEG, WEBP magic bytes and rejects SVG', () => {
      assert.equal(detectBoardMediaMimeType(VALID_PNG), 'image/png');
      assert.equal(detectBoardMediaMimeType(VALID_JPEG), 'image/jpeg');
      assert.equal(detectBoardMediaMimeType(VALID_WEBP), 'image/webp');
      assert.equal(detectBoardMediaMimeType(FAKE_SVG), null);
    });

    it('uploads, serves with safe headers, replaces, deletes, and cleans up cover & background independently', async () => {
      const { owner, member, board } = await createFixture();
      const authHeader = { Authorization: `Bearer ${owner.accessToken}` };
      const memberAuth = { Authorization: `Bearer ${member.accessToken}` };

      // 1. MEMBER cannot upload cover (403)
      const memberFd = new FormData();
      memberFd.append('file', new Blob([VALID_PNG], { type: 'image/png' }), 'cover.png');
      const memberRes = await fetch(`${baseUrl}/api/v1/boards/${board.id}/cover`, {
        method: 'POST',
        headers: memberAuth,
        body: memberFd,
      });
      assert.equal(memberRes.status, 403);

      // 2. Rejects SVG (415)
      const svgFd = new FormData();
      svgFd.append('file', new Blob([FAKE_SVG], { type: 'image/svg+xml' }), 'evil.svg');
      const svgRes = await fetch(`${baseUrl}/api/v1/boards/${board.id}/cover`, {
        method: 'POST',
        headers: authHeader,
        body: svgFd,
      });
      assert.equal(svgRes.status, 415);

      // 3. Rejects > 10MB (413)
      const bigBuf = Buffer.alloc(MAX_BOARD_MEDIA_BYTES + 1, 0x41);
      const bigFd = new FormData();
      bigFd.append('file', new Blob([bigBuf], { type: 'image/png' }), 'huge.png');
      const bigRes = await fetch(`${baseUrl}/api/v1/boards/${board.id}/cover`, {
        method: 'POST',
        headers: authHeader,
        body: bigFd,
      });
      assert.equal(bigRes.status, 413);

      // 4. Upload cover (PNG) and background (WEBP) independently
      const coverFd1 = new FormData();
      coverFd1.append('file', new Blob([VALID_PNG], { type: 'image/png' }), 'cover1.png');
      const coverRes1 = await fetch(`${baseUrl}/api/v1/boards/${board.id}/cover`, {
        method: 'POST',
        headers: authHeader,
        body: coverFd1,
      });
      assert.equal(coverRes1.status, 200);
      const coverJson1 = (await coverRes1.json()) as {
        data: { coverUrl: string; coverStorageKey: string; backgroundUrl: string | null };
      };
      const coverKey1 = coverJson1.data.coverStorageKey;
      storageKeysToClean.push(coverKey1);
      assert.equal(coverJson1.data.coverUrl, `/api/v1/boards/${board.id}/cover/${coverKey1}`);
      assert.equal(coverJson1.data.backgroundUrl, null);

      const bgFd1 = new FormData();
      bgFd1.append('file', new Blob([VALID_WEBP], { type: 'image/webp' }), 'bg1.webp');
      const bgRes1 = await fetch(`${baseUrl}/api/v1/boards/${board.id}/background`, {
        method: 'POST',
        headers: authHeader,
        body: bgFd1,
      });
      assert.equal(bgRes1.status, 200);
      const bgJson1 = (await bgRes1.json()) as {
        data: { backgroundUrl: string; backgroundStorageKey: string; coverStorageKey: string };
      };
      const bgKey1 = bgJson1.data.backgroundStorageKey;
      storageKeysToClean.push(bgKey1);
      assert.equal(bgJson1.data.coverStorageKey, coverKey1);

      // 5. GET cover & background return inline, nosniff, proper Content-Type, private immutable Cache-Control
      const getCover = await fetch(`${baseUrl}${coverJson1.data.coverUrl}`, {
        headers: memberAuth,
      });
      assert.equal(getCover.status, 200);
      assert.equal(getCover.headers.get('content-type'), 'image/png');
      assert.equal(getCover.headers.get('content-disposition'), 'inline');
      assert.equal(getCover.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(getCover.headers.get('cache-control'), 'private, max-age=31536000, immutable');

      const getBg = await fetch(`${baseUrl}${bgJson1.data.backgroundUrl}`, {
        headers: memberAuth,
      });
      assert.equal(getBg.status, 200);
      assert.equal(getBg.headers.get('content-type'), 'image/webp');
      assert.equal(getBg.headers.get('content-disposition'), 'inline');
      assert.equal(getBg.headers.get('x-content-type-options'), 'nosniff');

      // 6. retryPendingObjectCleanups skips active coverStorageKey & backgroundStorageKey
      await prisma.pendingObjectCleanup.createMany({
        data: [
          { storageKey: coverKey1, nextAttemptAt: new Date(Date.now() - 1000) },
          { storageKey: bgKey1, nextAttemptAt: new Date(Date.now() - 1000) },
        ],
      });
      const mem = createMemoryStorage();
      const skipCover = await retryPendingObjectCleanups(mem.storage, 50, new Date(), coverKey1);
      const skipBg = await retryPendingObjectCleanups(mem.storage, 50, new Date(), bgKey1);
      assert.equal(skipCover.skippedReferenced, 1);
      assert.equal(skipBg.skippedReferenced, 1);
      assert.equal(mem.deletedKeys.length, 0);
      await prisma.pendingObjectCleanup.deleteMany({
        where: { storageKey: { in: [coverKey1, bgKey1] } },
      });

      // 7. Replace cover queues old key into PendingObjectCleanup
      const coverFd2 = new FormData();
      coverFd2.append('file', new Blob([VALID_JPEG], { type: 'image/jpeg' }), 'cover2.jpg');
      const coverRes2 = await fetch(`${baseUrl}/api/v1/boards/${board.id}/cover`, {
        method: 'POST',
        headers: authHeader,
        body: coverFd2,
      });
      assert.equal(coverRes2.status, 200);
      const coverJson2 = (await coverRes2.json()) as { data: { coverStorageKey: string } };
      const coverKey2 = coverJson2.data.coverStorageKey;
      storageKeysToClean.push(coverKey2);
      const queuedOldCover = await prisma.pendingObjectCleanup.findUnique({
        where: { storageKey: coverKey1 },
      });
      assert.ok(queuedOldCover);

      // 8. deleteArchivedBoard queues active coverKey2 & bgKey1 into PendingObjectCleanup
      await prisma.board.update({ where: { id: board.id }, data: { archivedAt: new Date() } });
      await deleteArchivedBoard(owner.user.id, board.id, board.name);
      const queuedCover2 = await prisma.pendingObjectCleanup.findUnique({
        where: { storageKey: coverKey2 },
      });
      const queuedBg1 = await prisma.pendingObjectCleanup.findUnique({
        where: { storageKey: bgKey1 },
      });
      assert.ok(queuedCover2);
      assert.ok(queuedBg1);
    });
  });
});
