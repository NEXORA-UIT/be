import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { BoardRole, DocumentStatus, UserStatus, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';
import { knowledgeBaseRouter } from '../../src/modules/knowledge-base/routes/index.js';
import {
  buildContentDisposition,
  validateKnowledgeBaseFile,
} from '../../src/modules/knowledge-base/utils/document-file.util.js';
import { redactSecrets } from '../../src/modules/knowledge-base/utils/secret-redaction.util.js';
import { errorMiddleware } from '../../src/shared/middlewares/error.middleware.js';

describe('Knowledge Base module (be#10)', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let appServer: Server;
  let aiStubServer: Server;
  let baseUrl: string;
  const originalAiUrl = process.env.AI_SERVICE_URL;
  const originalAiKey = process.env.AI_SERVICE_API_KEY;

  let nextUploadShouldFail = false;
  let lastUploadHeaders: Record<string, string | string[] | undefined> = {};
  let lastUploadBodyText = '';
  let lastDeleteUrl = '';
  let nextAnswerPayload: Record<string, unknown> = {
    question: 'test',
    board_id: '',
    answer:
      'Use token ghp_secretToken1234567890 and key AIzaSyDummySecretKey1234567890 and sk-live-secret1234567890.',
    refused: false,
    citations: [
      {
        chunk_id: randomUUID(),
        document_id: randomUUID(),
        file_name: 'Tài liệu thiết kế.txt',
        page_number: 1,
        start_offset: 0,
        end_offset: 80,
        snippet: 'Leaked ghp_anotherSecret9999999 in snippet',
      },
    ],
  };

  before(async () => {
    // Start a local stub FastAPI server so we test full HTTP + aiServiceClient flow
    const aiStub = express();
    aiStub.post('/v1/documents', (req, res) => {
      lastUploadHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', () => {
        lastUploadBodyText = Buffer.concat(chunks).toString('utf8');
        if (nextUploadShouldFail) {
          res.status(502).json({ detail: 'Tika extraction failed' });
          return;
        }
        const docIdMatch = lastUploadBodyText.match(/name="document_id"\r\n\r\n([0-9a-f-]{36})/i);
        const genMatch = lastUploadBodyText.match(
          /name="processing_generation"\r\n\r\n([0-9a-f-]{36})/i,
        );
        const stubDocId = docIdMatch?.[1] ?? randomUUID();
        const hasReclaim = /name="reclaim"\r\n\r\ntrue/i.test(lastUploadBodyText);
        prisma.knowledgeDocument
          .findUnique({
            where: { id: stubDocId },
            select: { status: true },
          })
          .then((existing) => {
            if (existing?.status === DocumentStatus.PROCESSING && !hasReclaim) {
              res.status(409).json({
                detail:
                  `Document ${stubDocId} is currently in PROCESSING status. ` +
                  'Pass reclaim=True to take ownership.',
              });
              return;
            }
            return prisma.knowledgeDocument
              .update({
                where: { id: stubDocId },
                data: {
                  metadata: {
                    model_id: 'gemini-embedding-001',
                    dimension: 1024,
                    chunking_version: '2.0.0',
                  },
                },
              })
              .then(() => {
                res.status(201).json({
                  document_id: stubDocId,
                  status: 'READY',
                  chunk_count: 5,
                  total_tokens: 420,
                  processing_generation: genMatch?.[1] ?? null,
                });
              });
          })
          .catch(() => {
            res.status(500).json({ detail: 'stub metadata write failed' });
          });
      });
    });

    aiStub.delete('/v1/documents/:documentId', (req, res) => {
      lastDeleteUrl = req.originalUrl;
      res.status(200).json({
        document_id: req.params.documentId,
        deleted: true,
        chunks_deleted: 5,
      });
    });

    aiStub.post('/v1/answer', express.json(), (req, res) => {
      res.status(200).json({
        ...nextAnswerPayload,
        question: req.body.question,
        board_id: req.body.board_id,
      });
    });

    aiStubServer = aiStub.listen(0);
    await new Promise<void>((resolve) => aiStubServer.once('listening', resolve));
    const aiAddr = aiStubServer.address();
    if (!aiAddr || typeof aiAddr === 'string') throw new Error('AI stub failed to bind');
    process.env.AI_SERVICE_URL = `http://127.0.0.1:${aiAddr.port}`;
    process.env.AI_SERVICE_API_KEY = 'test-ai-service-key';

    const app = express();
    app.use(express.json({ limit: '32kb' }));
    app.use('/api/v1', knowledgeBaseRouter);
    app.use(errorMiddleware);
    appServer = app.listen(0);
    await new Promise<void>((resolve) => appServer.once('listening', resolve));
    const addr = appServer.address();
    if (!addr || typeof addr === 'string') throw new Error('App server failed to bind');
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  after(async () => {
    process.env.AI_SERVICE_URL = originalAiUrl;
    process.env.AI_SERVICE_API_KEY = originalAiKey;
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => aiStubServer.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function createActor(name: string) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@kb.test`, fullName: name },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, accessToken: tokens.accessToken };
  }

  async function createBoardFixture() {
    const owner = await createActor('kb-owner');
    const pm = await createActor('kb-pm');
    const member = await createActor('kb-member');
    const outsider = await createActor('kb-outsider');

    const workspace = await createWorkspace(owner.user.id, {
      name: `KB Workspace ${randomUUID()}`,
    });
    workspaceIds.push(workspace.id);

    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId: workspace.id, userId: pm.user.id, role: WorkspaceRole.MEMBER },
        { workspaceId: workspace.id, userId: member.user.id, role: WorkspaceRole.MEMBER },
      ],
    });

    const board = await createBoard(owner.user.id, workspace.id, {
      name: `KB Board ${randomUUID()}`,
    });

    await prisma.boardMembership.deleteMany({ where: { boardId: board.id, role: BoardRole.PM } });
    await prisma.boardMembership.createMany({
      data: [
        { boardId: board.id, userId: pm.user.id, role: BoardRole.PM },
        { boardId: board.id, userId: member.user.id, role: BoardRole.MEMBER },
      ],
    });

    return { owner, pm, member, outsider, workspace, board };
  }

  it('redacts secrets and formats RFC 5987 UTF-8 Content-Disposition', () => {
    const redacted = redactSecrets(
      'Tokens: ghp_1234567890abcdef, AIzaSyAbCdEfGhIjKlMnOpQrStUv, sk-test-1234567890abcdef',
    );
    assert.equal(redacted, 'Tokens: [REDACTED], [REDACTED], [REDACTED]');

    const disposition = buildContentDisposition('Báo cáo thiết kế (v1).pdf');
    assert.match(disposition, /^attachment; filename=".+"; filename\*=UTF-8''/);
    assert.ok(disposition.includes(encodeURIComponent('Báo cáo thiết kế')));

    assert.throws(() => validateKnowledgeBaseFile('malware.exe', Buffer.from('x')));
  });

  it('supports upload 201 READY, list BigInt->Number, UTF-8 download, retry, delete, and RAG SSE + history', async () => {
    const { owner, pm, member, outsider, board } = await createBoardFixture();

    // 1. Upload .txt with UTF-8 filename by PM -> 201 READY
    nextUploadShouldFail = false;
    const utf8Name = 'Tài liệu kiến trúc.txt';
    const fileContent = 'Nexora Knowledge Base RAG verification content.';
    const form = new FormData();
    form.append('file', new Blob([fileContent], { type: 'text/plain' }), utf8Name);

    const uploadRes = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pm.accessToken}` },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploadJson = (await uploadRes.json()) as {
      success: boolean;
      data: {
        id: string;
        fileName: string;
        fileSize: number;
        status: string;
        chunkCount: number;
        processingGeneration: string;
      };
    };
    assert.equal(uploadJson.success, true);
    assert.equal(uploadJson.data.status, DocumentStatus.READY);
    assert.equal(uploadJson.data.chunkCount, 5);
    assert.equal(typeof uploadJson.data.fileSize, 'number');
    assert.equal(uploadJson.data.fileSize, Buffer.byteLength(fileContent));
    assert.equal(lastUploadHeaders.authorization, 'Bearer test-ai-service-key');
    assert.ok(lastUploadBodyText.includes('name="processing_generation"'));
    assert.ok(lastUploadBodyText.includes('name="storage_key"'));

    const docId = uploadJson.data.id;
    const uploadedRow = await prisma.knowledgeDocument.findUnique({
      where: { id: docId },
      select: { metadata: true },
    });
    assert.deepEqual(uploadedRow?.metadata, {
      model_id: 'gemini-embedding-001',
      dimension: 1024,
      chunking_version: '2.0.0',
    });

    // 2. List documents as Member -> 200 with numeric fileSize
    const listRes = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      data: Array<{ id: string; fileSize: number; status: string }>;
    };
    assert.equal(listJson.data.length, 1);
    assert.equal(listJson.data[0]?.id, docId);
    assert.equal(typeof listJson.data[0]?.fileSize, 'number');

    // 3. Download document as Member -> binary matches + RFC 5987 header
    const downloadRes = await fetch(`${baseUrl}/documents/${docId}/download`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    assert.equal(downloadRes.status, 200);
    const disposition = downloadRes.headers.get('content-disposition') ?? '';
    assert.ok(disposition.includes("filename*=UTF-8''"));
    assert.equal(await downloadRes.text(), fileContent);

    // 4. Upload failure -> real HTTP 502 AI_EXTRACTION_FAILED (row persisted as FAILED), then Retry -> 200 READY with new processingGeneration
    nextUploadShouldFail = true;
    const failForm = new FormData();
    failForm.append('file', new Blob(['retry test content'], { type: 'text/plain' }), 'retry.txt');
    const failUploadRes = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner.accessToken}` },
      body: failForm,
    });
    assert.equal(failUploadRes.status, 502);
    const failJson = (await failUploadRes.json()) as {
      success: boolean;
      error: {
        code: string;
        details: Array<{ documentId: string; status: string }>;
      };
    };
    assert.equal(failJson.success, false);
    assert.equal(failJson.error.code, 'AI_EXTRACTION_FAILED');
    assert.equal(failJson.error.details[0]?.status, DocumentStatus.FAILED);
    const failedDocId = failJson.error.details[0]!.documentId;
    const failedRow = await prisma.knowledgeDocument.findUnique({
      where: { id: failedDocId },
      select: { status: true, processingGeneration: true, metadata: true },
    });
    assert.equal(failedRow?.status, DocumentStatus.FAILED);
    assert.ok(
      failedRow?.metadata &&
        typeof failedRow.metadata === 'object' &&
        'errorMessage' in failedRow.metadata,
    );
    const firstGen = failedRow?.processingGeneration;

    nextUploadShouldFail = false;
    const retryRes = await fetch(`${baseUrl}/documents/${failedDocId}/retry`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    assert.equal(retryRes.status, 200);
    const retryJson = (await retryRes.json()) as {
      data: { id: string; status: string; processingGeneration: string };
    };
    assert.equal(retryJson.data.status, DocumentStatus.READY);
    assert.notEqual(retryJson.data.processingGeneration, firstGen);
    assert.ok(lastUploadBodyText.includes('name="reclaim"'));
    const retriedRow = await prisma.knowledgeDocument.findUnique({
      where: { id: failedDocId },
      select: { metadata: true },
    });
    assert.deepEqual(retriedRow?.metadata, {
      model_id: 'gemini-embedding-001',
      dimension: 1024,
      chunking_version: '2.0.0',
    });

    // 5. RAG SSE query as Member -> X-Accel-Buffering: no + redacted secrets + history saved
    const ragRes = await fetch(`${baseUrl}/boards/${board.id}/rag/query`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${member.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ question: 'What is the architecture?' }),
    });
    assert.equal(ragRes.status, 200);
    assert.match(ragRes.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(ragRes.headers.get('x-accel-buffering'), 'no');
    const sseBody = await ragRes.text();
    assert.ok(sseBody.includes('event: answer.delta'));
    assert.ok(sseBody.includes('event: citation'));
    assert.ok(sseBody.includes('event: done'));
    assert.ok(!sseBody.includes('ghp_secretToken'));
    assert.ok(!sseBody.includes('AIzaSyDummySecret'));
    assert.ok(!sseBody.includes('sk-live-secret'));
    assert.ok(!sseBody.includes('ghp_anotherSecret'));
    assert.ok(sseBody.includes('[REDACTED]'));

    // 6. RAG History CRUD
    const historyRes = await fetch(`${baseUrl}/boards/${board.id}/rag/history`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as {
      data: Array<{ id: string; question: string; answer: string }>;
    };
    assert.equal(historyJson.data.length, 1);
    assert.equal(historyJson.data[0]?.question, 'What is the architecture?');
    assert.ok(!historyJson.data[0]?.answer.includes('ghp_secretToken'));

    const deleteHistRes = await fetch(
      `${baseUrl}/boards/${board.id}/rag/history/${historyJson.data[0]!.id}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${member.accessToken}` },
      },
    );
    assert.equal(deleteHistRes.status, 200);

    const historyAfterRes = await fetch(`${baseUrl}/boards/${board.id}/rag/history`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    const historyAfterJson = (await historyAfterRes.json()) as { data: unknown[] };
    assert.equal(historyAfterJson.data.length, 0);

    // 7. RBAC enforcement
    const memberUploadForm = new FormData();
    memberUploadForm.append('file', new Blob(['nope'], { type: 'text/plain' }), 'nope.txt');
    const memberUploadRes = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${member.accessToken}` },
      body: memberUploadForm,
    });
    assert.equal(memberUploadRes.status, 403);

    const outsiderListRes = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      headers: { authorization: `Bearer ${outsider.accessToken}` },
    });
    assert.equal(outsiderListRes.status, 403);

    const outsiderRagRes = await fetch(`${baseUrl}/boards/${board.id}/rag/query`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${outsider.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ question: 'blocked?' }),
    });
    assert.equal(outsiderRagRes.status, 403);

    // 8. Delete document as PM -> soft delete + AI delete called
    const deleteDocRes = await fetch(`${baseUrl}/documents/${docId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${pm.accessToken}` },
    });
    assert.equal(deleteDocRes.status, 200);
    assert.ok(lastDeleteUrl.includes(`/v1/documents/${docId}?board_id=${board.id}`));

    const downloadAfterDelete = await fetch(`${baseUrl}/documents/${docId}/download`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    assert.equal(downloadAfterDelete.status, 404);

    // Also delete the second document to clean up storage
    await fetch(`${baseUrl}/documents/${failedDocId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
  });

  it('blocks Frozen workspace, Archived board, and Locked user', async () => {
    const { owner, member, workspace, board } = await createBoardFixture();

    // Freeze workspace
    await prisma.workspace.update({ where: { id: workspace.id }, data: { isFrozen: true } });
    const frozenQuery = await fetch(`${baseUrl}/boards/${board.id}/rag/query`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${member.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ question: 'frozen?' }),
    });
    assert.equal(frozenQuery.status, 403);

    // Unfreeze and archive board
    await prisma.workspace.update({ where: { id: workspace.id }, data: { isFrozen: false } });
    await prisma.board.update({ where: { id: board.id }, data: { archivedAt: new Date() } });
    const archivedList = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    assert.equal(archivedList.status, 403);

    // Unarchive and lock user
    await prisma.board.update({ where: { id: board.id }, data: { archivedAt: null } });
    await prisma.user.update({
      where: { id: member.user.id },
      data: { status: UserStatus.LOCKED },
    });
    const lockedList = await fetch(`${baseUrl}/boards/${board.id}/documents`, {
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    assert.ok(lockedList.status === 401 || lockedList.status === 403);
  });
});
