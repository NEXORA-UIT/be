import { Router } from 'express';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import {
  createWikiPageController,
  deleteWikiPageController,
  getWikiGraphController,
  getWikiPageController,
  getWikiTreeController,
  listWikiPageVersionsController,
  listWikiTrashController,
  restoreWikiPageController,
  rollbackWikiPageController,
  seedWikiStructureController,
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
