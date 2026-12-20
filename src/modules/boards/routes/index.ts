import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import { validateBody } from '../../../shared/middlewares/validate-body.middleware.js';
import {
  FUNCTIONAL_ROLES,
  getBoardPlaybook,
  PLAYBOOK_TEMPLATES,
  updateBoardMemberProfile,
  updateBoardPlaybook,
} from '../services/board-playbook.service.js';
import {
  addBoardMemberSchema,
  archiveListSchema,
  assignBoardPmSchema,
  createBoardSchema,
  createListSchema,
  confirmDeleteBoardSchema,
  reorderListSchema,
  updateBoardMemberSchema,
  updateBoardSchema,
  updateListSchema,
} from '../dto/board.schema.js';
import {
  addBoardMemberController,
  archiveBoardController,
  assignBoardPmController,
  createBoardController,
  deleteBoardController,
  getBoardController,
  listBoardMembersController,
  listWorkspaceBoardsController,
  leaveBoardController,
  removeBoardMemberController,
  restoreBoardController,
  updateBoardController,
  updateBoardMemberController,
} from '../controllers/board.controller.js';
import {
  archiveListController,
  createListController,
  listBoardListsController,
  reorderListController,
  restoreListController,
  updateListController,
} from '../controllers/list.controller.js';

export const boardsRouter = Router();

const updatePlaybookSchema = z.strictObject({
  playbookTemplate: z.enum(PLAYBOOK_TEMPLATES).nullable().optional(),
  playbookMarkdown: z.string().max(20_000).nullable().optional(),
});

const updateMemberProfileSchema = z.strictObject({
  functionalRole: z.enum(FUNCTIONAL_ROLES).nullable().optional(),
  skills: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
});

boardsRouter.post(
  '/workspaces/:id/boards',
  requireAuth,
  validateBody(createBoardSchema),
  createBoardController,
);
boardsRouter.get('/workspaces/:id/boards', requireAuth, listWorkspaceBoardsController);
boardsRouter.get('/boards/:id', requireAuth, getBoardController);
boardsRouter.patch(
  '/boards/:id',
  requireAuth,
  validateBody(updateBoardSchema),
  updateBoardController,
);
boardsRouter.patch('/boards/:id/archive', requireAuth, archiveBoardController);
boardsRouter.patch('/boards/:id/unarchive', requireAuth, restoreBoardController);
boardsRouter.delete(
  '/boards/:id',
  requireAuth,
  validateBody(confirmDeleteBoardSchema),
  deleteBoardController,
);
boardsRouter.patch(
  '/boards/:id/pm',
  requireAuth,
  validateBody(assignBoardPmSchema),
  assignBoardPmController,
);
boardsRouter.get('/boards/:id/members', requireAuth, listBoardMembersController);
boardsRouter.post(
  '/boards/:id/members',
  requireAuth,
  validateBody(addBoardMemberSchema),
  addBoardMemberController,
);
boardsRouter.patch(
  '/boards/:boardId/members/:userId/profile',
  requireAuth,
  validateBody(updateMemberProfileSchema),
  async (request, response, next) => {
    try {
      const boardId = String(request.params.boardId);
      const userId = String(request.params.userId);
      const data = await updateBoardMemberProfile(
        request.auth.userId,
        boardId,
        userId,
        request.body,
      );
      response.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },
);
boardsRouter.get('/boards/:boardId/playbook', requireAuth, async (request, response, next) => {
  try {
    const data = await getBoardPlaybook(request.auth.userId, String(request.params.boardId));
    response.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});
boardsRouter.put(
  '/boards/:boardId/playbook',
  requireAuth,
  validateBody(updatePlaybookSchema),
  async (request, response, next) => {
    try {
      const data = await updateBoardPlaybook(
        request.auth.userId,
        String(request.params.boardId),
        request.body,
      );
      response.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },
);
boardsRouter.patch(
  '/boards/:boardId/members/:userId',
  requireAuth,
  validateBody(updateBoardMemberSchema),
  updateBoardMemberController,
);
boardsRouter.delete('/boards/:id/members/:userId', requireAuth, removeBoardMemberController);
boardsRouter.post('/boards/:id/leave', requireAuth, leaveBoardController);

boardsRouter.get('/boards/:boardId/lists', requireAuth, listBoardListsController);
boardsRouter.post(
  '/boards/:boardId/lists',
  requireAuth,
  validateBody(createListSchema),
  createListController,
);
boardsRouter.patch('/lists/:id', requireAuth, validateBody(updateListSchema), updateListController);
boardsRouter.patch(
  '/lists/:id/position',
  requireAuth,
  validateBody(reorderListSchema),
  reorderListController,
);
boardsRouter.patch(
  '/lists/:id/archive',
  requireAuth,
  validateBody(archiveListSchema),
  archiveListController,
);
boardsRouter.patch('/lists/:id/restore', requireAuth, restoreListController);
