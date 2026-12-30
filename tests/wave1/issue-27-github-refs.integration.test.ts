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

describe('Issue #27: githubReferences, SSE Replace & Proposal Contract', () => {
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
  describe('#27 githubReferences, SSE replace, Proposal Contract', () => {
    it('resets DLP stream redactor buffer on reset()', () => {
      const redactor = createDlpStreamRedactor(192);
      const out1 = redactor.push('Draft with wrong citation [99]');
      assert.equal(out1, '');
      assert.ok(redactor.peekPending().includes('wrong citation'));
      redactor.reset();
      assert.equal(redactor.peekPending(), '');
      assert.equal(redactor.finalize(), '');
    });

    it('handles SSE replace buffer reset, sanitizes/persists githubReferences, and strips proposals for MEMBER', async () => {
      const { owner, member, board } = await createFixture();
      const origUrl = process.env.AI_SERVICE_URL;
      const origKey = process.env.AI_SERVICE_API_KEY;
      process.env.AI_SERVICE_URL = 'http://ai-stub.local';
      process.env.AI_SERVICE_API_KEY = 'test-key';

      const ssePayload = [
        'event: delta\n',
        'data: {"text":"Stale wrong draft text "}\n\n',
        'event: replace\n',
        'data: {"request_id":"req-123","text":""}\n\n',
        'event: delta\n',
        'data: {"text":"Clean final answer [G1]"}\n\n',
        'event: done\n',
        'data: ' +
          JSON.stringify({
            answer: 'Clean final answer [G1]',
            github_references: [
              {
                label: 'G1',
                kind: 'pr',
                repository: 'NEXORA-UIT/be',
                url: 'https://github.com/NEXORA-UIT/be/pull/42',
                title: 'Fix bug',
              },
              {
                label: 'G2',
                kind: 'issue',
                repo: 'evil/repo',
                url: 'https://evil.example.com/phish',
                title: 'Untrusted',
              },
              {
                label: 'G3',
                kind: 'issue',
                repository: 'NEXORA-UIT/be',
                url: 'https://user:pass@github.com/NEXORA-UIT/be/issues/1',
                title: 'Creds in URL',
              },
              {
                label: 'G4',
                kind: 'issue',
                repository: 'NEXORA-UIT/be',
                url: 'https://github.com:8443/NEXORA-UIT/be/issues/2',
                title: 'Custom port',
              },
              {
                label: 'G5',
                kind: 'issue',
                repository: 'NEXORA-UIT/be',
                url: 'https://github.com/',
                title: 'Root path only',
              },
              {
                label: 'G6',
                kind: 'issue',
                repository: 'NEXORA-UIT/be',
                url: 'https://github.com/NEXORA-UIT/be\n/issues/3',
                title: 'Control char in URL',
              },
            ],
            proposed_actions: [
              {
                actionType: AiActionType.CREATE_CARD,
                summary: 'Hidden from member',
                payload: { title: 'Should not reach member' },
              },
            ],
          }) +
          '\n\n',
      ].join('');

      const makeFetch = (): typeof fetch => async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      };

      try {
        const memberRes = createFakeResponse();
        await streamAgentChat(
          member.user.id,
          board.id,
          { question: 'Check PRs' },
          memberRes as unknown as express.Response,
          makeFetch(),
        );
        assert.ok(memberRes.body.includes('event: replace'));
        assert.ok(memberRes.body.includes('"requestId":"req-123"'));
        assert.ok(!memberRes.body.includes('Stale wrong draft text'));

        const doneMatch = memberRes.body.match(/event: done\ndata: (.*)\n\n/);
        assert.ok(doneMatch);
        const doneJson = JSON.parse(doneMatch[1]!) as Record<string, unknown>;
        assert.equal('proposed_actions' in doneJson, false);
        assert.equal('proposals' in doneJson, false);
        assert.deepEqual(doneJson.proposalIds, []);

        const refs = doneJson.githubReferences as Array<{
          label: string;
          repo: string;
          url: string | null;
        }>;
        assert.equal(refs.length, 6);
        assert.equal(refs[0]?.repo, 'NEXORA-UIT/be');
        assert.equal(refs[0]?.url, 'https://github.com/NEXORA-UIT/be/pull/42');
        assert.equal(refs[1]?.url, null);
        assert.equal(refs[2]?.url, null);
        assert.equal(refs[3]?.url, null);
        assert.equal(refs[4]?.url, null);
        assert.equal(refs[5]?.url, null);

        const convId = doneJson.conversationId as string;
        const conv = await getConversation(member.user.id, board.id, convId);
        const assistantMsg = conv.messages.find((m) => m.role === AiMessageRole.ASSISTANT);
        assert.ok(assistantMsg);
        assert.equal(assistantMsg.content, 'Clean final answer [G1]');
        assert.ok(Array.isArray(assistantMsg.githubReferences));
        assert.equal(
          (assistantMsg.githubReferences as Array<{ url: string | null }>)[1]?.url,
          null,
        );

        // Verify proposalIds + asc order + lazy expiry on getConversation
        const conv2 = await prisma.aiConversation.create({
          data: { boardId: board.id, userId: owner.user.id, title: 'Proposals test' },
        });
        const msg = await prisma.aiMessage.create({
          data: { conversationId: conv2.id, role: AiMessageRole.ASSISTANT, content: 'Done' },
        });
        const p1 = await prisma.aiProposal.create({
          data: {
            boardId: board.id,
            conversationId: conv2.id,
            messageId: msg.id,
            requestedBy: owner.user.id,
            actionType: AiActionType.CREATE_CARD,
            status: AiProposalStatus.PENDING,
            summary: 'Older expired',
            payloadJson: { title: 'P1' },
            createdAt: new Date(Date.now() - 10_000),
            expiresAt: new Date(Date.now() - 1000),
          },
        });
        const p2 = await prisma.aiProposal.create({
          data: {
            boardId: board.id,
            conversationId: conv2.id,
            messageId: msg.id,
            requestedBy: owner.user.id,
            actionType: AiActionType.CREATE_CARD,
            status: AiProposalStatus.PENDING,
            summary: 'Newer active',
            payloadJson: { title: 'P2' },
            createdAt: new Date(Date.now() - 1_000),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });

        const fetched = await getConversation(owner.user.id, board.id, conv2.id);
        assert.equal(fetched.proposals[0]?.id, p1.id);
        assert.equal(fetched.proposals[0]?.status, AiProposalStatus.EXPIRED);
        assert.equal(fetched.proposals[1]?.id, p2.id);
        assert.deepEqual(fetched.messages[0]?.proposalIds, [p1.id, p2.id]);

        const filtered = await getConversation(owner.user.id, board.id, conv2.id, {
          proposalStatus: AiProposalStatus.EXPIRED,
        });
        assert.equal(filtered.proposals.length, 1);
        assert.equal(filtered.proposals[0]?.id, p1.id);

        // __KB_RAG_HISTORY__ excluded from getConversation and deleteConversation
        const ragConv = await prisma.aiConversation.create({
          data: { boardId: board.id, userId: owner.user.id, title: '__KB_RAG_HISTORY__' },
        });
        await assert.rejects(
          () => getConversation(owner.user.id, board.id, ragConv.id),
          (err: unknown) => (err as { status?: number }).status === 404,
        );
        await assert.rejects(
          () => deleteConversation(owner.user.id, board.id, ragConv.id),
          (err: unknown) => (err as { status?: number }).status === 404,
        );
      } finally {
        process.env.AI_SERVICE_URL = origUrl;
        process.env.AI_SERVICE_API_KEY = origKey;
      }
    });

    it('returns 400 VALIDATION_ERROR on invalid status/conversationId in GET /proposals', async () => {
      const { owner, board } = await createFixture();
      const testApp = express();
      testApp.use(express.json());
      testApp.use('/api/v1', aiRouter);
      testApp.use(errorMiddleware);
      const server: Server = testApp.listen(0);
      try {
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        const base = `http://127.0.0.1:${addr.port}/api/v1`;

        const badStatus = await fetch(`${base}/boards/${board.id}/ai/proposals?status=BOGUS`, {
          headers: { authorization: `Bearer ${owner.accessToken}` },
        });
        assert.equal(badStatus.status, 400);
        const badStatusBody = (await badStatus.json()) as { error: { code: string } };
        assert.equal(badStatusBody.error.code, 'VALIDATION_ERROR');

        const badConv = await fetch(
          `${base}/boards/${board.id}/ai/proposals?conversationId=not-a-uuid`,
          { headers: { authorization: `Bearer ${owner.accessToken}` } },
        );
        assert.equal(badConv.status, 400);
        const badConvBody = (await badConv.json()) as { error: { code: string } };
        assert.equal(badConvBody.error.code, 'VALIDATION_ERROR');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

});
