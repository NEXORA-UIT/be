import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { AiMessageRole, DocumentStatus, Prisma, type KnowledgeDocument } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { attachmentStorage } from '../../../infrastructure/storage/attachment-storage.js';
import type { ObjectStorage } from '../../../infrastructure/storage/object-storage.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
} from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import {
  AiServiceError,
  aiServiceClient,
  type AiAnswerResult,
  type AiServiceClient,
} from '../../ai/services/ai-service.client.js';
import {
  buildKnowledgeDocumentStorageKey,
  validateKnowledgeBaseFile,
} from '../utils/document-file.util.js';
import { redactSecrets } from '../utils/secret-redaction.util.js';
import { assertPromptSafe, scanOutputWithFirewall } from '../../ai/utils/prompt-firewall.util.js';

const RAG_HISTORY_CONVERSATION_TITLE = '__KB_RAG_HISTORY__';

export interface KnowledgeDocumentDto {
  id: string;
  boardId: string;
  uploadedBy: string;
  uploaderName?: string;
  fileName: string;
  fileExtension: string;
  mimeType: string;
  fileSize: number;
  checksum: string;
  status: DocumentStatus;
  processingGeneration: string | null;
  chunkCount: number;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RagCitationDto {
  chunkId: string;
  documentId: string;
  fileName: string;
  pageNumber: number | null;
  startOffset: number | null;
  endOffset: number | null;
  snippet: string | null;
}

export interface RagHistoryEntryDto {
  id: string;
  boardId: string;
  question: string;
  answer: string;
  refused: boolean;
  citations: RagCitationDto[];
  createdAt: Date;
}

export interface KnowledgeBaseDependencies {
  storage: ObjectStorage;
  aiClient: AiServiceClient;
}

const defaultDeps: KnowledgeBaseDependencies = {
  storage: attachmentStorage,
  aiClient: aiServiceClient,
};

function extractErrorMessage(metadata: Prisma.JsonValue | null | undefined): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null;
  }
  const value = (metadata as Record<string, unknown>).errorMessage;
  return typeof value === 'string' && value.trim() ? value : null;
}

function serializeDocument(
  doc: KnowledgeDocument & { uploader?: { fullName: string } | null },
): KnowledgeDocumentDto {
  const ext = extname(doc.fileName).replace(/^\./, '').toLowerCase();
  return {
    id: doc.id,
    boardId: doc.boardId,
    uploadedBy: doc.uploadedBy,
    ...(doc.uploader ? { uploaderName: doc.uploader.fullName } : {}),
    fileName: doc.fileName,
    fileExtension: ext,
    mimeType: doc.mimeType,
    fileSize: Number(doc.fileSize),
    checksum: doc.checksum,
    status: doc.status,
    processingGeneration: doc.processingGeneration ?? null,
    chunkCount: doc.chunkCount,
    errorMessage: extractErrorMessage(doc.metadata),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function sanitizeIngestionError(error: unknown): string {
  if (error instanceof AppError) {
    return redactSecrets(error.message).slice(0, 500);
  }
  if (error instanceof Error) {
    return redactSecrets(error.message).slice(0, 500);
  }
  return 'Document ingestion failed';
}

export async function requireActiveBoardReadAccess(userId: string, boardId: string) {
  const access = await requireBoardAccess(userId, boardId);
  if (access.workspaceArchivedAt || access.boardArchivedAt) {
    throw accessErrors.archived();
  }
  if (access.isFrozen) {
    throw accessErrors.frozen();
  }
  return access;
}

function mapIngestionError(error: unknown, documentId: string): AppError {
  const rawMessage = sanitizeIngestionError(error);
  const lower = rawMessage.toLowerCase();
  const details = [{ documentId, status: DocumentStatus.FAILED }];

  if (error instanceof AiServiceError) {
    if (error.status === 409) {
      return new AppError(409, 'DOCUMENT_PROCESSING_CONFLICT', rawMessage, details);
    }
    if (error.status === 415) {
      return new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', rawMessage, details);
    }
    if (error.status === 422) {
      const code =
        lower.includes('scanned') || lower.includes('no text') || lower.includes('empty text')
          ? 'SCANNED_PDF_NO_TEXT'
          : 'AI_EXTRACTION_FAILED';
      return new AppError(422, code, rawMessage, details);
    }
    if (error.status === 503) {
      return new AppError(503, 'AI_SERVICE_UNAVAILABLE', rawMessage, details);
    }
    if (error.status === 504) {
      return new AppError(504, 'AI_SERVICE_TIMEOUT', rawMessage, details);
    }
    const status = error.status >= 400 && error.status < 600 ? error.status : 502;
    return new AppError(status, 'AI_EXTRACTION_FAILED', rawMessage, details);
  }

  if (error instanceof AppError) {
    return new AppError(error.status, error.code, rawMessage, details);
  }

  return new AppError(502, 'AI_EXTRACTION_FAILED', rawMessage, details);
}

async function queueOrDeleteObject(storage: ObjectStorage, storageKey: string): Promise<void> {
  try {
    await storage.delete(storageKey);
  } catch {
    await prisma.pendingObjectCleanup
      .upsert({
        where: { storageKey },
        update: {},
        create: { storageKey },
      })
      .catch(() => undefined);
  }
}

export async function uploadKnowledgeDocument(
  userId: string,
  boardId: string,
  file: { originalname: string; buffer: Buffer },
  deps: KnowledgeBaseDependencies = defaultDeps,
): Promise<KnowledgeDocumentDto> {
  const access = await requireBoardWriteAccess(userId, boardId);
  const validated = validateKnowledgeBaseFile(file.originalname, file.buffer);
  const checksum = createHash('sha256').update(file.buffer).digest('hex');

  const existingDuplicate = await prisma.knowledgeDocument.findFirst({
    where: { boardId, checksum, deletedAt: null },
    select: { id: true, fileName: true, status: true },
  });
  if (existingDuplicate) {
    throw new AppError(
      409,
      'DOCUMENT_DUPLICATE',
      'A document with identical content already exists on this board',
      [
        {
          existingDocumentId: existingDuplicate.id,
          fileName: existingDuplicate.fileName,
          status: existingDuplicate.status,
        },
      ],
    );
  }

  const documentId = randomUUID();
  const processingGeneration = randomUUID();
  const storageKey = buildKnowledgeDocumentStorageKey(
    access.workspaceId,
    boardId,
    documentId,
    validated.fileName,
  );

  await deps.storage.put(file.buffer, {
    storageKey,
    contentType: validated.mimeType,
    fileName: validated.fileName,
  });

  let created;
  try {
    created = await prisma.knowledgeDocument.create({
      data: {
        id: documentId,
        boardId,
        uploadedBy: userId,
        fileName: validated.fileName,
        storageKey,
        mimeType: validated.mimeType,
        fileSize: BigInt(file.buffer.byteLength),
        checksum,
        status: DocumentStatus.PENDING,
        processingGeneration,
        chunkCount: 0,
        metadata: {},
      },
      include: { uploader: { select: { fullName: true } } },
    });
  } catch (dbError) {
    await queueOrDeleteObject(deps.storage, storageKey);
    if (dbError instanceof Prisma.PrismaClientKnownRequestError && dbError.code === 'P2002') {
      const dup = await prisma.knowledgeDocument.findFirst({
        where: { boardId, checksum, deletedAt: null },
        select: { id: true, fileName: true, status: true },
      });
      throw new AppError(
        409,
        'DOCUMENT_DUPLICATE',
        'A document with identical content already exists on this board',
        dup
          ? [
              {
                existingDocumentId: dup.id,
                fileName: dup.fileName,
                status: dup.status,
              },
            ]
          : [],
      );
    }
    throw dbError;
  }

  try {
    const aiResult = await deps.aiClient.uploadDocument({
      file: file.buffer,
      fileName: validated.fileName,
      mimeType: validated.mimeType,
      boardId,
      uploadedBy: userId,
      documentId,
      processingGeneration,
      storageKey,
      reclaim: true,
    });

    const resolvedStatus =
      aiResult.status === DocumentStatus.READY ? DocumentStatus.READY : DocumentStatus.FAILED;
    if (resolvedStatus !== DocumentStatus.READY) {
      await prisma.knowledgeDocument.update({
        where: { id: documentId },
        data: {
          status: DocumentStatus.FAILED,
          chunkCount: Number.isFinite(aiResult.chunk_count)
            ? aiResult.chunk_count
            : created.chunkCount,
          processingGeneration: aiResult.processing_generation ?? processingGeneration,
          metadata: { errorMessage: 'Document extraction failed in AI service' },
        },
      });
      throw new AppError(422, 'AI_EXTRACTION_FAILED', 'Document extraction failed in AI service', [
        { documentId, status: DocumentStatus.FAILED },
      ]);
    }

    const updated = await prisma.knowledgeDocument.update({
      where: { id: documentId },
      data: {
        status: DocumentStatus.READY,
        chunkCount: Number.isFinite(aiResult.chunk_count)
          ? aiResult.chunk_count
          : created.chunkCount,
        processingGeneration: aiResult.processing_generation ?? processingGeneration,
      },
      include: { uploader: { select: { fullName: true } } },
    });
    return serializeDocument(updated);
  } catch (error) {
    if (
      error instanceof AppError &&
      error.code === 'AI_EXTRACTION_FAILED' &&
      error.status === 422 &&
      Array.isArray(error.details) &&
      error.details.length > 0
    ) {
      throw error;
    }
    const errorMessage = sanitizeIngestionError(error);
    await prisma.knowledgeDocument.update({
      where: { id: documentId },
      data: {
        status: DocumentStatus.FAILED,
        metadata: { errorMessage },
      },
    });
    throw mapIngestionError(error, documentId);
  }
}

export async function listKnowledgeDocuments(
  userId: string,
  boardId: string,
): Promise<KnowledgeDocumentDto[]> {
  await requireActiveBoardReadAccess(userId, boardId);
  const documents = await prisma.knowledgeDocument.findMany({
    where: { boardId, deletedAt: null },
    orderBy: { createdAt: 'desc' },
    include: { uploader: { select: { fullName: true } } },
  });
  return documents.map(serializeDocument);
}

export async function downloadKnowledgeDocument(
  userId: string,
  documentId: string,
  deps: KnowledgeBaseDependencies = defaultDeps,
): Promise<{ fileName: string; mimeType: string; content: Buffer }> {
  const document = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, deletedAt: null },
  });
  if (!document) {
    throw accessErrors.notFound('Document');
  }
  await requireActiveBoardReadAccess(userId, document.boardId);
  const content = await deps.storage.get(document.storageKey);
  return {
    fileName: document.fileName,
    mimeType: document.mimeType,
    content,
  };
}

export async function retryKnowledgeDocument(
  userId: string,
  documentId: string,
  deps: KnowledgeBaseDependencies = defaultDeps,
): Promise<KnowledgeDocumentDto> {
  const document = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, deletedAt: null },
  });
  if (!document) {
    throw accessErrors.notFound('Document');
  }
  await requireBoardWriteAccess(userId, document.boardId);

  if (document.status === DocumentStatus.READY) {
    throw new AppError(
      409,
      'DOCUMENT_ALREADY_READY',
      'Document is already ready and cannot be retried',
    );
  }
  if (
    document.status === DocumentStatus.PROCESSING &&
    Date.now() - document.updatedAt.getTime() < 5 * 60_000
  ) {
    throw new AppError(
      409,
      'DOCUMENT_PROCESSING_CONFLICT',
      'Document is currently processing; please wait before retrying',
    );
  }

  const nextGeneration = randomUUID();
  await prisma.knowledgeDocument.update({
    where: { id: document.id },
    data: {
      status: DocumentStatus.PROCESSING,
      processingGeneration: nextGeneration,
      metadata: {},
    },
  });

  try {
    const content = await deps.storage.get(document.storageKey);
    const aiResult = await deps.aiClient.uploadDocument({
      file: content,
      fileName: document.fileName,
      mimeType: document.mimeType,
      boardId: document.boardId,
      uploadedBy: document.uploadedBy,
      documentId: document.id,
      processingGeneration: nextGeneration,
      storageKey: document.storageKey,
      reclaim: true,
    });

    const resolvedStatus =
      aiResult.status === DocumentStatus.READY ? DocumentStatus.READY : DocumentStatus.FAILED;
    if (resolvedStatus !== DocumentStatus.READY) {
      await prisma.knowledgeDocument.update({
        where: { id: document.id },
        data: {
          status: DocumentStatus.FAILED,
          chunkCount: Number.isFinite(aiResult.chunk_count)
            ? aiResult.chunk_count
            : document.chunkCount,
          processingGeneration: aiResult.processing_generation ?? nextGeneration,
          metadata: { errorMessage: 'Document extraction failed in AI service' },
        },
      });
      throw new AppError(422, 'AI_EXTRACTION_FAILED', 'Document extraction failed in AI service', [
        { documentId: document.id, status: DocumentStatus.FAILED },
      ]);
    }

    const updated = await prisma.knowledgeDocument.update({
      where: { id: document.id },
      data: {
        status: DocumentStatus.READY,
        chunkCount: Number.isFinite(aiResult.chunk_count)
          ? aiResult.chunk_count
          : document.chunkCount,
        processingGeneration: aiResult.processing_generation ?? nextGeneration,
      },
      include: { uploader: { select: { fullName: true } } },
    });
    return serializeDocument(updated);
  } catch (error) {
    if (
      error instanceof AppError &&
      error.code === 'AI_EXTRACTION_FAILED' &&
      error.status === 422 &&
      Array.isArray(error.details) &&
      error.details.length > 0
    ) {
      throw error;
    }
    const errorMessage = sanitizeIngestionError(error);
    await prisma.knowledgeDocument.update({
      where: { id: document.id },
      data: {
        status: DocumentStatus.FAILED,
        metadata: { errorMessage },
      },
    });
    throw mapIngestionError(error, document.id);
  }
}

export async function deleteKnowledgeDocument(
  userId: string,
  documentId: string,
  deps: KnowledgeBaseDependencies = defaultDeps,
): Promise<{ id: string; deleted: true }> {
  const document = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, deletedAt: null },
  });
  if (!document) {
    throw accessErrors.notFound('Document');
  }
  await requireBoardWriteAccess(userId, document.boardId);

  // Best-effort AI chunk cleanup; fallback to direct DB delete so chunks are always purged.
  try {
    await deps.aiClient.deleteDocument({
      documentId: document.id,
      boardId: document.boardId,
    });
  } catch {
    // Continue with local soft delete & chunk purge
  }

  await prisma.$transaction([
    prisma.documentChunk.deleteMany({ where: { documentId: document.id } }),
    prisma.knowledgeDocument.update({
      where: { id: document.id },
      data: { deletedAt: new Date(), chunkCount: 0 },
    }),
  ]);

  try {
    await deps.storage.delete(document.storageKey);
  } catch {
    // Queue for async cleanup if object storage is transiently unreachable
    await prisma.pendingObjectCleanup
      .upsert({
        where: { storageKey: document.storageKey },
        update: {},
        create: { storageKey: document.storageKey },
      })
      .catch(() => undefined);
  }

  return { id: document.id, deleted: true };
}

export async function executeRagQuery(
  userId: string,
  boardId: string,
  input: { question: string; topK?: number; candidateK?: number; signal?: AbortSignal },
  deps: KnowledgeBaseDependencies = defaultDeps,
): Promise<{
  answer: string;
  refused: boolean;
  citations: RagCitationDto[];
  historyEntryId: string;
}> {
  const access = await requireActiveBoardReadAccess(userId, boardId);
  const firewallContext = { userId, workspaceId: access.workspaceId, boardId };
  await assertPromptSafe(input.question, 'rag', fetch, firewallContext);

  const aiResult: AiAnswerResult = await deps.aiClient.answerQuestion({
    boardId,
    question: input.question,
    topK: input.topK,
    candidateK: input.candidateK,
    signal: input.signal,
  });

  const firewallScan = await scanOutputWithFirewall(aiResult.answer ?? '', fetch, firewallContext);
  const redactedAnswer = redactSecrets(firewallScan.redactedText);
  const citations: RagCitationDto[] = await Promise.all(
    (aiResult.citations ?? []).map(async (c) => {
      let snippet: string | null = null;
      if (c.snippet) {
        const snippetScan = await scanOutputWithFirewall(c.snippet, fetch, firewallContext);
        snippet = redactSecrets(snippetScan.redactedText);
      }
      return {
        chunkId: c.chunk_id,
        documentId: c.document_id,
        fileName: c.file_name,
        pageNumber: c.page_number ?? null,
        startOffset: c.start_offset ?? null,
        endOffset: c.end_offset ?? null,
        snippet,
      };
    }),
  );

  const historyEntryId = await saveRagHistoryEntry(userId, boardId, {
    question: input.question,
    answer: redactedAnswer,
    refused: Boolean(aiResult.refused),
    citations,
  });

  return {
    answer: redactedAnswer,
    refused: Boolean(aiResult.refused),
    citations,
    historyEntryId,
  };
}

async function getOrCreateRagHistoryConversation(userId: string, boardId: string) {
  const existing = await prisma.aiConversation.findFirst({
    where: { boardId, userId, title: RAG_HISTORY_CONVERSATION_TITLE },
  });
  if (existing) return existing;
  return prisma.aiConversation.create({
    data: {
      boardId,
      userId,
      title: RAG_HISTORY_CONVERSATION_TITLE,
    },
  });
}

async function saveRagHistoryEntry(
  userId: string,
  boardId: string,
  entry: {
    question: string;
    answer: string;
    refused: boolean;
    citations: RagCitationDto[];
  },
): Promise<string> {
  const conversation = await getOrCreateRagHistoryConversation(userId, boardId);
  const assistantMessage = await prisma.aiMessage.create({
    data: {
      conversationId: conversation.id,
      role: AiMessageRole.ASSISTANT,
      content: entry.answer,
      citations: entry.citations as unknown as Prisma.InputJsonValue,
      toolCalls: {
        question: entry.question,
        refused: entry.refused,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  return assistantMessage.id;
}

export async function listRagHistory(
  userId: string,
  boardId: string,
): Promise<RagHistoryEntryDto[]> {
  await requireActiveBoardReadAccess(userId, boardId);
  const conversation = await prisma.aiConversation.findFirst({
    where: { boardId, userId, title: RAG_HISTORY_CONVERSATION_TITLE },
    select: { id: true },
  });
  if (!conversation) return [];

  const messages = await prisma.aiMessage.findMany({
    where: { conversationId: conversation.id, role: AiMessageRole.ASSISTANT },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  return messages.map((msg) => {
    const meta =
      msg.toolCalls && typeof msg.toolCalls === 'object' && !Array.isArray(msg.toolCalls)
        ? (msg.toolCalls as Record<string, unknown>)
        : {};
    const citations = Array.isArray(msg.citations)
      ? (msg.citations as unknown as RagCitationDto[])
      : [];
    return {
      id: msg.id,
      boardId,
      question: typeof meta.question === 'string' ? meta.question : '',
      answer: msg.content,
      refused: Boolean(meta.refused),
      citations,
      createdAt: msg.createdAt,
    };
  });
}

export async function deleteRagHistoryEntry(
  userId: string,
  boardId: string,
  entryId: string,
): Promise<void> {
  await requireActiveBoardReadAccess(userId, boardId);
  const conversation = await prisma.aiConversation.findFirst({
    where: { boardId, userId, title: RAG_HISTORY_CONVERSATION_TITLE },
    select: { id: true },
  });
  if (!conversation) {
    throw accessErrors.notFound('RAG history entry');
  }
  const deleted = await prisma.aiMessage.deleteMany({
    where: { id: entryId, conversationId: conversation.id },
  });
  if (deleted.count === 0) {
    throw accessErrors.notFound('RAG history entry');
  }
}

export async function clearRagHistory(userId: string, boardId: string): Promise<void> {
  await requireActiveBoardReadAccess(userId, boardId);
  const conversation = await prisma.aiConversation.findFirst({
    where: { boardId, userId, title: RAG_HISTORY_CONVERSATION_TITLE },
    select: { id: true },
  });
  if (!conversation) return;
  await prisma.aiMessage.deleteMany({
    where: { conversationId: conversation.id },
  });
}
