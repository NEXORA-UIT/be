import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import { parseRagQueryBody, parseUuidParam } from '../dto/knowledge-base.schema.js';
import {
  clearRagHistory,
  deleteKnowledgeDocument,
  deleteRagHistoryEntry,
  downloadKnowledgeDocument,
  executeRagQuery,
  listKnowledgeDocuments,
  listRagHistory,
  requireActiveBoardReadAccess,
  retryKnowledgeDocument,
  uploadKnowledgeDocument,
} from '../services/knowledge-base.service.js';
import { buildContentDisposition, MAX_KB_FILE_BYTES } from '../utils/document-file.util.js';
import { redactSecrets } from '../utils/secret-redaction.util.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_KB_FILE_BYTES,
    files: 1,
  },
});

export function uploadSingleDocumentMiddleware(
  request: Request,
  response: Response,
  next: NextFunction,
) {
  upload.single('file')(request, response, (error: unknown) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        next(new AppError(413, ERROR_CODE.payloadTooLarge, 'File size exceeds the 15MB limit'));
        return;
      }
      next(new AppError(400, ERROR_CODE.validation, error.message));
      return;
    }
    next(error);
  });
}

function writeSseEvent(response: Response, event: string, data: Record<string, unknown>) {
  if (response.writableEnded) return;
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(data)}\n\n`);
}

export async function uploadDocumentController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  const file = request.file;
  if (!file) {
    throw new AppError(400, ERROR_CODE.validation, 'A file field is required');
  }
  const document = await uploadKnowledgeDocument(request.auth.userId, boardId, {
    originalname: file.originalname,
    buffer: file.buffer,
  });
  response.status(201).json({ success: true, data: document });
}

export async function listDocumentsController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  const documents = await listKnowledgeDocuments(request.auth.userId, boardId);
  response.json({ success: true, data: documents });
}

export async function downloadDocumentController(request: Request, response: Response) {
  const documentId = parseUuidParam(request.params.documentId, 'documentId');
  const { fileName, mimeType, content } = await downloadKnowledgeDocument(
    request.auth.userId,
    documentId,
  );
  response.setHeader('Content-Type', mimeType || 'application/octet-stream');
  response.setHeader('Content-Length', String(content.byteLength));
  response.setHeader('Content-Disposition', buildContentDisposition(fileName));
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.send(content);
}

export async function retryDocumentController(request: Request, response: Response) {
  const documentId = parseUuidParam(request.params.documentId, 'documentId');
  const document = await retryKnowledgeDocument(request.auth.userId, documentId);
  response.json({ success: true, data: document });
}

export async function deleteDocumentController(request: Request, response: Response) {
  const documentId = parseUuidParam(request.params.documentId, 'documentId');
  const result = await deleteKnowledgeDocument(request.auth.userId, documentId);
  response.json({ success: true, data: result });
}

export async function queryRagController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  const input = parseRagQueryBody(request.body);
  // Enforce RBAC and active workspace/board state before switching to SSE stream
  await requireActiveBoardReadAccess(request.auth.userId, boardId);

  const correlationId = randomUUID();
  const abortController = new AbortController();
  response.on('close', () => {
    if (!response.writableEnded) {
      abortController.abort();
    }
  });

  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();

  try {
    const result = await executeRagQuery(request.auth.userId, boardId, {
      question: input.question,
      topK: input.topK,
      candidateK: input.candidateK,
      signal: abortController.signal,
    });

    writeSseEvent(response, 'answer.delta', {
      schemaVersion: 1,
      correlationId,
      delta: result.answer,
    });

    for (const citation of result.citations) {
      writeSseEvent(response, 'citation', {
        schemaVersion: 1,
        correlationId,
        ...citation,
      });
    }

    writeSseEvent(response, 'done', {
      schemaVersion: 1,
      correlationId,
      refused: result.refused,
      historyEntryId: result.historyEntryId,
      citations: result.citations,
    });
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'RAG_QUERY_FAILED';
    const rawMessage =
      error instanceof AppError ? error.message : 'Unable to complete Knowledge Base query';
    writeSseEvent(response, 'error', {
      schemaVersion: 1,
      correlationId,
      code,
      message: redactSecrets(rawMessage),
    });
  } finally {
    if (!response.writableEnded) {
      response.end();
    }
  }
}

export async function listRagHistoryController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  const items = await listRagHistory(request.auth.userId, boardId);
  response.json({ success: true, data: items });
}

export async function deleteRagHistoryEntryController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  const entryId = parseUuidParam(request.params.entryId, 'entryId');
  await deleteRagHistoryEntry(request.auth.userId, boardId, entryId);
  response.json({ success: true, data: { id: entryId, deleted: true } });
}

export async function clearRagHistoryController(request: Request, response: Response) {
  const boardId = parseUuidParam(request.params.boardId, 'boardId');
  await clearRagHistory(request.auth.userId, boardId);
  response.json({ success: true, data: { cleared: true } });
}
