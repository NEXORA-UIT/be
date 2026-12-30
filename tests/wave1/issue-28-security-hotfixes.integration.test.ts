import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import {
  AiActionType,
  AiMessageRole,
  AiProposalStatus,
  BoardRole,
  DocumentStatus,
  ListStatusGroup,
  UserStatus,
  WorkspaceRole,
} from '@prisma/client';
import { app as mainApp } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import {
  assertValidAttachmentStorageKey,
  type ObjectStorage,
} from '../../src/infrastructure/storage/object-storage.js';
import { attachmentStorage } from '../../src/infrastructure/storage/attachment-storage.js';
import { sweepStaleProcessingDocuments } from '../../src/jobs/scheduled-jobs.js';
import {
  createDlpStreamRedactor,
  deleteConversation,
  getConversation,
  streamAgentChat,
} from '../../src/modules/ai/services/ai-agent.service.js';
import { decideProposal } from '../../src/modules/ai/services/ai-proposal.service.js';
import {
  AiServiceError,
  createAiServiceClient,
} from '../../src/modules/ai/services/ai-service.client.js';
import { aiRouter } from '../../src/modules/ai/routes/index.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import {
  createBoard,
  deleteArchivedBoard,
} from '../../src/modules/boards/services/board.service.js';
import { archiveList } from '../../src/modules/boards/services/list.service.js';
import { retryPendingObjectCleanups } from '../../src/modules/collaboration/services/collaboration.service.js';
import {
  executeRagQuery,
  retryKnowledgeDocument,
  uploadKnowledgeDocument,
} from '../../src/modules/knowledge-base/services/knowledge-base.service.js';
import { validateKnowledgeBaseFile } from '../../src/modules/knowledge-base/utils/document-file.util.js';
import { assertCardCanEnterDone } from '../../src/modules/planning/dependencies/dependency.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';
import { errorMiddleware } from '../../src/shared/middlewares/error.middleware.js';

function createMemoryStorage() {
  const store = new Map<string, Buffer>();
  const deletedKeys: string[] = [];
  const storage: ObjectStorage = {
    async put(content, { storageKey }) {
      store.set(storageKey, Buffer.from(content));
      return storageKey;
    },
    async get(storageKey) {
      const value = store.get(storageKey);
      if (!value) throw new Error(`Missing key: ${storageKey}`);
      return value;
    },
    async delete(storageKey) {
      deletedKeys.push(storageKey);
      store.delete(storageKey);
    },
  };
  return { storage, store, deletedKeys };
}

function createFakeResponse() {
  const headers = new Map<string, string>();
  const chunks: string[] = [];
  let statusCode = 200;
  let writableEnded = false;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      writableEnded = true;
      return res;
    },
    on() {
      return res;
    },
    get writableEnded() {
      return writableEnded;
    },
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    get body() {
      return chunks.join('');
    },
  };
  return res;
}

describe('Issue #28: P1 Security & Integrity Hotfixes', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const storageKeysToClean: string[] = [];

  async function createUser(prefix: string) {
    const user = await prisma.user.create({
      data: {
        email: `${prefix}-${randomUUID()}@nexora.test`,
        fullName: prefix,
        status: UserStatus.ACTIVE,
        passwordHash: 'hash',
      },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, accessToken: tokens.accessToken };
  }

  async function createFixture() {
    const owner = await createUser('w1-owner');
    const member = await createUser('w1-member');
    const workspace = await createWorkspace(owner.user.id, { name: `W1-${randomUUID()}` });
    workspaceIds.push(workspace.id);
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: WorkspaceRole.MEMBER },
    });
    const board = await createBoard(owner.user.id, workspace.id, { name: `B1-${randomUUID()}` });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: BoardRole.MEMBER },
    });
    return { owner, member, workspace, board };
  }

  after(async () => {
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

  // ── BE-W1.1 (#26) ──────────────────────────────────────────────────────────
  describe('#28 P1 security & integrity hotfixes', () => {
    it('blocks canary tokens in executeRagQuery answer and citation snippet', async () => {
      const { owner, board } = await createFixture();
      const origFwUrl = process.env.PROMPT_FIREWALL_URL;
      const origFwKey = process.env.PROMPT_FIREWALL_API_KEY;
      const fwStub = express();
      fwStub.use(express.json());
      fwStub.post('/v1/scan/input', (_req, res) => {
        res.json({ verdict: 'ALLOW', score: 0, matched_rules: [] });
      });
      fwStub.post('/v1/scan/output', (req, res) => {
        const text = String((req.body as { text?: unknown }).text ?? '');
        const leaked = text.includes('CANARY-TEST-SECRET-9876');
        res.json({
          redacted_text: leaked ? '[REDACTED]' : text,
          alertTriggered: leaked,
          canary_leaked: leaked,
        });
      });
      const fwServer: Server = fwStub.listen(0);
      await new Promise<void>((resolve) => fwServer.once('listening', resolve));
      const fwAddr = fwServer.address();
      assert.ok(fwAddr && typeof fwAddr !== 'string');
      process.env.PROMPT_FIREWALL_URL = `http://127.0.0.1:${fwAddr.port}`;
      process.env.PROMPT_FIREWALL_API_KEY = 'test-fw-key';

      const mem = createMemoryStorage();
      try {
        const aiClientAnswerLeak = {
          async uploadDocument() {
            throw new Error('unused');
          },
          async deleteDocument() {
            throw new Error('unused');
          },
          async answerQuestion() {
            return {
              question: 'q',
              board_id: board.id,
              answer: 'Here is CANARY-TEST-SECRET-9876 leaked',
              refused: false,
              citations: [],
            };
          },
        };
        await assert.rejects(
          () =>
            executeRagQuery(
              owner.user.id,
              board.id,
              { question: 'hello' },
              { storage: mem.storage, aiClient: aiClientAnswerLeak },
            ),
          (err: unknown) => (err as { code?: string }).code === 'CANARY_LEAK_DETECTED',
        );

        const aiClientSnippetLeak = {
          async uploadDocument() {
            throw new Error('unused');
          },
          async deleteDocument() {
            throw new Error('unused');
          },
          async answerQuestion() {
            return {
              question: 'q',
              board_id: board.id,
              answer: 'Safe answer',
              refused: false,
              citations: [
                {
                  chunk_id: randomUUID(),
                  document_id: randomUUID(),
                  file_name: 'a.txt',
                  snippet: 'Snippet leaked CANARY-TEST-SECRET-9876',
                },
              ],
            };
          },
        };
        await assert.rejects(
          () =>
            executeRagQuery(
              owner.user.id,
              board.id,
              { question: 'hello' },
              { storage: mem.storage, aiClient: aiClientSnippetLeak },
            ),
          (err: unknown) => (err as { code?: string }).code === 'CANARY_LEAK_DETECTED',
        );
      } finally {
        process.env.PROMPT_FIREWALL_URL = origFwUrl;
        process.env.PROMPT_FIREWALL_API_KEY = origFwKey;
        await new Promise<void>((resolve) => fwServer.close(() => resolve()));
      }
    });

    it('ignores soft-deleted prerequisites in assertCardCanEnterDone and protects archiveList -> DONE', async () => {
      const { owner, board } = await createFixture();
      const lists = await prisma.list.findMany({ where: { boardId: board.id } });
      const todoList = lists.find((l) => l.statusGroup === ListStatusGroup.TODO)!;
      const doneList = lists.find((l) => l.statusGroup === ListStatusGroup.DONE)!;

      const prereq = await prisma.card.create({
        data: {
          boardId: board.id,
          listId: todoList.id,
          cardKey: 'T-1',
          title: 'Prereq',
          position: 1024,
        },
      });
      const dependent = await prisma.card.create({
        data: {
          boardId: board.id,
          listId: todoList.id,
          cardKey: 'T-2',
          title: 'Dependent',
          position: 2048,
        },
      });
      await prisma.cardDependency.create({
        data: { cardId: dependent.id, dependsOnCardId: prereq.id },
      });

      const other = lists.find((list) => list.statusGroup === ListStatusGroup.IN_PROGRESS)!;
      await prisma.card.update({ where: { id: prereq.id }, data: { listId: other.id } });
      // An incomplete prerequisite outside the move must roll back the entire batch.
      await assert.rejects(
        () =>
          archiveList(owner.user.id, todoList.id, {
            archiveCards: false,
            moveCardsToListId: doneList.id,
          }),
        (err: unknown) => (err as { code?: string }).code === 'DEPENDENCY_NOT_MET',
      );

      await prisma.card.update({ where: { id: prereq.id }, data: { listId: todoList.id } });
      await archiveList(owner.user.id, todoList.id, {
        archiveCards: false,
        moveCardsToListId: doneList.id,
      });
      assert.equal(await prisma.card.count({ where: { boardId: board.id, listId: doneList.id } }), 2);

      // Soft-deleting prerequisite unblocks assertCardCanEnterDone
      await prisma.card.update({ where: { id: prereq.id }, data: { deletedAt: new Date() } });
      await assert.doesNotReject(() => assertCardCanEnterDone(prisma, dependent.id));
    });

    it('guards LINK_DEPENDENCIES against cycles and writes ActivityLog', async () => {
      const { owner, board } = await createFixture();
      const todoList = await prisma.list.findFirstOrThrow({
        where: { boardId: board.id, statusGroup: ListStatusGroup.TODO },
      });
      const cardA = await prisma.card.create({
        data: { boardId: board.id, listId: todoList.id, cardKey: 'C-1', title: 'A', position: 100 },
      });
      const cardB = await prisma.card.create({
        data: { boardId: board.id, listId: todoList.id, cardKey: 'C-2', title: 'B', position: 200 },
      });

      const okProposal = await prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: owner.user.id,
          actionType: AiActionType.LINK_DEPENDENCIES,
          summary: 'A depends on B',
          payloadJson: { cardId: cardA.id, dependsOnCardIds: [cardB.id] },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await decideProposal(owner.user.id, board.id, okProposal.id, { decision: 'APPROVE' });

      const log = await prisma.activityLog.findFirst({
        where: { boardId: board.id, cardId: cardA.id, action: 'CARD_DEPENDENCY_ADDED' },
      });
      assert.ok(log);

      const cycleProposal = await prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: owner.user.id,
          actionType: AiActionType.LINK_DEPENDENCIES,
          summary: 'B depends on A (cycle)',
          payloadJson: { cardId: cardB.id, dependsOnCardIds: [cardA.id] },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await assert.rejects(
        () => decideProposal(owner.user.id, board.id, cycleProposal.id, { decision: 'APPROVE' }),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'DEPENDENCY_CYCLE',
      );
    });

    it('accepts 20,000-char Vietnamese JSON payload without 413 and hardens avatar upload', async () => {
      const { owner } = await createFixture();
      const server: Server = mainApp.listen(0);
      try {
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        const base = `http://127.0.0.1:${addr.port}/api/v1`;

        // 20k Vietnamese chars (~50-60kb UTF-8 > old 32kb limit, < 256kb limit)
        const bigText = 'Xin chào tiếng Việt có dấu — '.repeat(720);
        assert.ok(bigText.length >= 20_000);
        const bigNoteRes = await fetch(`${base}/quick-notes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${owner.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ content: bigText }),
        });
        assert.notEqual(bigNoteRes.status, 413);

        // Oversized avatar -> 413
        const bigAvatar = new FormData();
        bigAvatar.append(
          'avatar',
          new Blob([Buffer.alloc(5 * 1024 * 1024 + 100, 0x89)], { type: 'image/png' }),
          'huge.png',
        );
        const bigAvatarRes = await fetch(`${base}/auth/me/avatar`, {
          method: 'POST',
          headers: { authorization: `Bearer ${owner.accessToken}` },
          body: bigAvatar,
        });
        assert.equal(bigAvatarRes.status, 413);

        // Fake SVG disguised as PNG -> 400 INVALID_AVATAR_TYPE
        const fakeSvg = new FormData();
        fakeSvg.append(
          'avatar',
          new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: 'image/png' }),
          'evil.png',
        );
        const fakeSvgRes = await fetch(`${base}/auth/me/avatar`, {
          method: 'POST',
          headers: { authorization: `Bearer ${owner.accessToken}` },
          body: fakeSvg,
        });
        assert.equal(fakeSvgRes.status, 400);
        const fakeSvgJson = (await fakeSvgRes.json()) as { error: { code: string } };
        assert.equal(fakeSvgJson.error.code, 'INVALID_AVATAR_TYPE');

        // Valid PNG avatar -> 200 + nosniff on upload and GET
        const pngBytes = Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        ]);
        const validAvatar = new FormData();
        validAvatar.append('avatar', new Blob([pngBytes], { type: 'image/png' }), 'ok.png');
        const okRes = await fetch(`${base}/auth/me/avatar`, {
          method: 'POST',
          headers: { authorization: `Bearer ${owner.accessToken}` },
          body: validAvatar,
        });
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
        const okJson = (await okRes.json()) as { data: { avatarUrl: string } };
        const avatarKey = okJson.data.avatarUrl.split('/').pop()!;
        storageKeysToClean.push(avatarKey);

        const getAvatarRes = await fetch(`${base}/auth/avatars/${avatarKey}`);
        assert.equal(getAvatarRes.status, 200);
        assert.equal(getAvatarRes.headers.get('x-content-type-options'), 'nosniff');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});

