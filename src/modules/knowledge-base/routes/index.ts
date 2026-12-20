import { Router } from 'express';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import { requireAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';
import {
  clearRagHistoryController,
  deleteDocumentController,
  deleteRagHistoryEntryController,
  downloadDocumentController,
  listDocumentsController,
  listRagHistoryController,
  queryRagController,
  retryDocumentController,
  uploadDocumentController,
  uploadSingleDocumentMiddleware,
} from '../controllers/knowledge-base.controller.js';

export const knowledgeBaseRouter = Router();

knowledgeBaseRouter.post(
  '/boards/:boardId/documents',
  requireAuth,
  uploadSingleDocumentMiddleware,
  uploadDocumentController,
);
knowledgeBaseRouter.get('/boards/:boardId/documents', requireAuth, listDocumentsController);
knowledgeBaseRouter.get('/documents/:documentId/download', requireAuth, downloadDocumentController);
knowledgeBaseRouter.post('/documents/:documentId/retry', requireAuth, retryDocumentController);
knowledgeBaseRouter.delete('/documents/:documentId', requireAuth, deleteDocumentController);

knowledgeBaseRouter.post(
  '/boards/:boardId/rag/query',
  requireAuth,
  requireAiEnabled,
  queryRagController,
);
knowledgeBaseRouter.get('/boards/:boardId/rag/history', requireAuth, listRagHistoryController);
knowledgeBaseRouter.delete('/boards/:boardId/rag/history', requireAuth, clearRagHistoryController);
knowledgeBaseRouter.delete(
  '/boards/:boardId/rag/history/:entryId',
  requireAuth,
  deleteRagHistoryEntryController,
);
