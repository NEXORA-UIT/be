import { Router } from 'express';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import {
  convertDocumentToWikiPageController,
  createWikiPageController,
  decideWikiProposalController,
  deleteWikiPageController,
  dismissWikiPageStaleController,
  getWikiGraphController,
  getWikiJobController,
  getWikiPageController,
  getWikiTreeController,
  listWikiPageProposalsController,
  listWikiPageVersionsController,
  listWikiTrashController,
  queryWikiRagController,
  reindexWikiPageController,
  requestAutoWikiUpdateController,
  restoreWikiPageController,
  rollbackWikiPageController,
  seedWikiStructureController,
  triggerWikiStaleCheckController,
  updateWikiPageController,
} from '../controllers/wiki.controller.js';

export const wikiRouter = Router();

wikiRouter.get('/workspaces/:wsId/wiki/tree', requireAuth, getWikiTreeController);
wikiRouter.get('/workspaces/:wsId/wiki/trash', requireAuth, listWikiTrashController);
wikiRouter.get('/workspaces/:wsId/wiki/graph', requireAuth, getWikiGraphController);
wikiRouter.post('/workspaces/:wsId/wiki/seed-structure', requireAuth, seedWikiStructureController);

wikiRouter.post('/workspaces/:wsId/wiki/pages', requireAuth, createWikiPageController);
wikiRouter.get('/workspaces/:wsId/wiki/pages/:pageId', requireAuth, getWikiPageController);
wikiRouter.patch('/workspaces/:wsId/wiki/pages/:pageId', requireAuth, updateWikiPageController);
wikiRouter.delete('/workspaces/:wsId/wiki/pages/:pageId', requireAuth, deleteWikiPageController);
wikiRouter.post(
  '/workspaces/:wsId/wiki/pages/:pageId/restore',
  requireAuth,
  restoreWikiPageController,
);
wikiRouter.get(
  '/workspaces/:wsId/wiki/pages/:pageId/versions',
  requireAuth,
  listWikiPageVersionsController,
);
wikiRouter.post(
  '/workspaces/:wsId/wiki/pages/:pageId/rollback',
  requireAuth,
  rollbackWikiPageController,
);
wikiRouter.post(
  '/workspaces/:wsId/wiki/pages/:pageId/reindex',
  requireAuth,
  reindexWikiPageController,
);
wikiRouter.post(
  '/workspaces/:wsId/wiki/pages/:pageId/stale/dismiss',
  requireAuth,
  dismissWikiPageStaleController,
);
wikiRouter.post(
  '/workspaces/:wsId/wiki/documents/:docId/convert-to-page',
  requireAuth,
  convertDocumentToWikiPageController,
);
wikiRouter.get('/workspaces/:wsId/wiki/jobs/:jobId', requireAuth, getWikiJobController);
wikiRouter.post('/workspaces/:wsId/wiki/stale-check', requireAuth, triggerWikiStaleCheckController);
wikiRouter.post('/workspaces/:wsId/wiki/rag/query', requireAuth, queryWikiRagController);
wikiRouter.post(
  '/workspaces/:wsId/wiki/pages/:pageId/ai-update',
  requireAuth,
  requestAutoWikiUpdateController,
);
wikiRouter.get(
  '/workspaces/:wsId/wiki/pages/:pageId/proposals',
  requireAuth,
  listWikiPageProposalsController,
);
wikiRouter.post(
  '/workspaces/:wsId/wiki/proposals/:proposalId/decide',
  requireAuth,
  decideWikiProposalController,
);
