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

describe('Issue #26: KB Upload Hardening', () => {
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
  describe('#26 KB Upload hardening', () => {
    it('validates magic-bytes for .pdf, .docx, .txt, and .md', () => {
      assert.equal(
        validateKnowledgeBaseFile('spec.pdf', Buffer.from('%PDF-1.7\ncontent')).mimeType,
        'application/pdf',
      );
      assert.equal(
        validateKnowledgeBaseFile('spec.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))
          .mimeType,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      assert.equal(
        validateKnowledgeBaseFile('notes.txt', Buffer.from('Xin chào thế giới')).mimeType,
        'text/plain',
      );
      assert.equal(
        validateKnowledgeBaseFile('README.md', Buffer.from('# Heading\n\nNội dung')).mimeType,
        'text/markdown',
      );

      assert.throws(
        () => validateKnowledgeBaseFile('fake.pdf', Buffer.from('not a pdf')),
        (err: unknown) => (err as { status?: number }).status === 415,
      );
      assert.throws(
        () => validateKnowledgeBaseFile('fake.docx', Buffer.from('plain text')),
        (err: unknown) => (err as { status?: number }).status === 415,
      );
      assert.throws(
        () => validateKnowledgeBaseFile('bin.txt', Buffer.from([0x61, 0x00, 0x62])),
        (err: unknown) => (err as { status?: number }).status === 415,
      );
      assert.throws(
        () => validateKnowledgeBaseFile('bad.md', Buffer.from([0xff, 0xfe, 0xfd])),
        (err: unknown) => (err as { status?: number }).status === 415,
      );
    });

    it('loosens assertValidAttachmentStorageKey to allow seeded non-v4 UUIDs', () => {
      assert.doesNotThrow(() =>
        assertValidAttachmentStorageKey('00000000-0000-0000-0000-000000000001'),
      );
      assert.doesNotThrow(() =>
        assertValidAttachmentStorageKey(
          'workspaces/00000000-0000-0000-0000-000000000001/boards/00000000-0000-0000-0000-000000000002/00000000-0000-0000-0000-000000000003/seed.md',
        ),
      );
      assert.throws(() => assertValidAttachmentStorageKey('../etc/passwd'));
    });

    it('enforces SHA-256 dedup per board with 409 DOCUMENT_DUPLICATE and maps AI errors to real HTTP statuses', async () => {
      const { owner, board } = await createFixture();
      const mem = createMemoryStorage();
      const content = Buffer.from('# Duplicate check doc\nContent here');

      let mode: 'ready' | '409' | '422-scanned' | '503' = 'ready';
      const aiClient = {
        async uploadDocument() {
          if (mode === '409') throw new AiServiceError(409, 'AI_INGESTION_FAILED', 'Lock conflict');
          if (mode === '422-scanned') {
            throw new AiServiceError(422, 'AI_INGESTION_FAILED', 'Scanned PDF has no text layer');
          }
          if (mode === '503') {
            throw new AiServiceError(503, 'AI_SERVICE_UNAVAILABLE', 'AI busy');
          }
          return {
            document_id: randomUUID(),
            status: 'READY',
            chunk_count: 2,
            processing_generation: randomUUID(),
          };
        },
        async deleteDocument() {
          return { document_id: '', deleted: true, chunks_deleted: 0 };
        },
        async answerQuestion() {
          return { question: '', board_id: board.id, answer: '', refused: false, citations: [] };
        },
      };

      const first = await uploadKnowledgeDocument(
        owner.user.id,
        board.id,
        { originalname: 'arch.md', buffer: content },
        { storage: mem.storage, aiClient },
      );
      assert.equal(first.status, DocumentStatus.READY);

      await assert.rejects(
        () =>
          uploadKnowledgeDocument(
            owner.user.id,
            board.id,
            { originalname: 'arch-copy.md', buffer: content },
            { storage: mem.storage, aiClient },
          ),
        (err: unknown) => {
          const e = err as {
            status?: number;
            code?: string;
            details?: Array<Record<string, unknown>>;
          };
          return (
            e.status === 409 &&
            e.code === 'DOCUMENT_DUPLICATE' &&
            e.details?.[0]?.existingDocumentId === first.id
          );
        },
      );

      // retry guards: READY -> 409 DOCUMENT_ALREADY_READY
      await assert.rejects(
        () => retryKnowledgeDocument(owner.user.id, first.id, { storage: mem.storage, aiClient }),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'DOCUMENT_ALREADY_READY',
      );

      // 422 scanned PDF -> SCANNED_PDF_NO_TEXT with FAILED row persisted
      mode = '422-scanned';
      let failedDocId = '';
      await assert.rejects(
        () =>
          uploadKnowledgeDocument(
            owner.user.id,
            board.id,
            { originalname: 'scan.pdf', buffer: Buffer.from('%PDF-1.7\nscanned') },
            { storage: mem.storage, aiClient },
          ),
        (err: unknown) => {
          const e = err as {
            status?: number;
            code?: string;
            details?: Array<{ documentId: string; status: string }>;
          };
          failedDocId = e.details?.[0]?.documentId ?? '';
          return (
            e.status === 422 &&
            e.code === 'SCANNED_PDF_NO_TEXT' &&
            e.details?.[0]?.status === 'FAILED'
          );
        },
      );
      const scannedRow = await prisma.knowledgeDocument.findUnique({ where: { id: failedDocId } });
      assert.equal(scannedRow?.status, DocumentStatus.FAILED);

      // Fresh PROCESSING -> 409 DOCUMENT_PROCESSING_CONFLICT
      await prisma.knowledgeDocument.update({
        where: { id: failedDocId },
        data: { status: DocumentStatus.PROCESSING, updatedAt: new Date() },
      });
      await assert.rejects(
        () =>
          retryKnowledgeDocument(owner.user.id, failedDocId, { storage: mem.storage, aiClient }),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'DOCUMENT_PROCESSING_CONFLICT',
      );

      // Stale sweeper marks > 10m PROCESSING as FAILED
      await prisma.knowledgeDocument.update({
        where: { id: failedDocId },
        data: { status: DocumentStatus.PROCESSING, updatedAt: new Date(Date.now() - 15 * 60_000) },
      });
      const swept = await sweepStaleProcessingDocuments();
      assert.ok(swept.sweptCount >= 1);
      const afterSweep = await prisma.knowledgeDocument.findUnique({ where: { id: failedDocId } });
      assert.equal(afterSweep?.status, DocumentStatus.FAILED);

      mode = 'ready';
      const retries = await Promise.allSettled(
        [1, 2].map(() =>
          retryKnowledgeDocument(owner.user.id, failedDocId, { storage: mem.storage, aiClient }),
        ),
      );
      assert.equal(retries.filter((result) => result.status === 'fulfilled').length, 1);
      const loser = retries.find((result) => result.status === 'rejected');
      assert.equal(loser?.reason.status, 409);
      const winner = await prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: failedDocId } });
      assert.equal(winner.status, DocumentStatus.READY);

      // 503 -> AI_SERVICE_UNAVAILABLE
      mode = '503';
      await assert.rejects(
        () =>
          uploadKnowledgeDocument(
            owner.user.id,
            board.id,
            { originalname: 'down.txt', buffer: Buffer.from('ai down test') },
            { storage: mem.storage, aiClient },
          ),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 503 &&
          (err as { code?: string }).code === 'AI_SERVICE_UNAVAILABLE',
      );

      // 409 -> DOCUMENT_PROCESSING_CONFLICT
      mode = '409';
      await assert.rejects(
        () =>
          uploadKnowledgeDocument(
            owner.user.id,
            board.id,
            { originalname: 'conflict.txt', buffer: Buffer.from('conflict test') },
            { storage: mem.storage, aiClient },
          ),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'DOCUMENT_PROCESSING_CONFLICT',
      );
    });

    it('queues KnowledgeDocument storageKeys in deleteArchivedBoard and skips active docs in retryPendingObjectCleanups', async () => {
      const { owner, workspace, board } = await createFixture();
      const docId = randomUUID();
      const storageKey = `workspaces/${workspace.id}/boards/${board.id}/${docId}/plan.md`;
      storageKeysToClean.push(storageKey);

      await prisma.knowledgeDocument.create({
        data: {
          id: docId,
          boardId: board.id,
          uploadedBy: owner.user.id,
          fileName: 'plan.md',
          storageKey,
          mimeType: 'text/markdown',
          fileSize: BigInt(10),
          checksum: createHash('sha256').update('plan-bytes').digest('hex'),
          status: DocumentStatus.READY,
        },
      });

      await prisma.pendingObjectCleanup.create({
        data: { storageKey, nextAttemptAt: new Date(Date.now() - 1000) },
      });
      const mem = createMemoryStorage();
      const skipRes = await retryPendingObjectCleanups(mem.storage, 50, new Date(), storageKey);
      assert.equal(skipRes.skippedReferenced, 1);
      assert.equal(mem.deletedKeys.length, 0);

      await prisma.pendingObjectCleanup.deleteMany({ where: { storageKey } });
      await prisma.board.update({ where: { id: board.id }, data: { archivedAt: new Date() } });
      await deleteArchivedBoard(owner.user.id, board.id, board.name);

      const queued = await prisma.pendingObjectCleanup.findUnique({ where: { storageKey } });
      assert.ok(queued);
    });

    it('preserves AI 4xx status codes in answerQuestion', async () => {
      const origKey = process.env.AI_SERVICE_API_KEY;
      process.env.AI_SERVICE_API_KEY = 'test-key';
      try {
        const client = createAiServiceClient(async () => {
          return new Response(JSON.stringify({ detail: 'Bad board query' }), { status: 400 });
        });
        await assert.rejects(
          () => client.answerQuestion({ boardId: randomUUID(), question: 'hi' }),
          (err: unknown) => (err as { status?: number }).status === 400,
        );
      } finally {
        process.env.AI_SERVICE_API_KEY = origKey;
      }
    });
  });

  // ── BE-W1.2 (#27) ──────────────────────────────────────────────────────────
});
