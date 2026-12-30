import { Router, type Request } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { requireBoardWriteAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import { validateBody } from '../../../shared/middlewares/validate-body.middleware.js';
import {
  deleteBoardMedia,
  getBoardMedia,
  MAX_BOARD_MEDIA_BYTES,
  uploadBoardMedia,
  type BoardMediaKind,
} from '../services/board-media.service.js';
import {
  getBoardPlaybook,
  PLAYBOOK_TEMPLATES,
  updateBoardPlaybook,
} from '../services/board-playbook.service.js';
import { updateBoardMember } from '../services/board.service.js';
import {
  addBoardMemberSchema,
  archiveListSchema,
  assignBoardPmSchema,
  createBoardSchema,
  createListSchema,
  confirmDeleteBoardSchema,
  FUNCTIONAL_ROLES,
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

const uuidSchema = z.string().uuid();

function paramUuid(request: Request, name: string): string {
  const parsed = uuidSchema.safeParse(request.params[name]);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
  }
  return parsed.data;
}

const updatePlaybookSchema = z.strictObject({
  playbookTemplate: z.enum(PLAYBOOK_TEMPLATES).nullable().optional(),
  playbookMarkdown: z.string().max(20_000).nullable().optional(),
});

const updateMemberProfileSchema = z
  .strictObject({
    functionalRole: z.enum(FUNCTIONAL_ROLES).nullable().optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  })
  .refine(
    (input) => input.functionalRole !== undefined || input.skills !== undefined,
    'Phải có ít nhất một trường cần cập nhật',
  );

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
      const boardId = paramUuid(request, 'boardId');
      const userId = paramUuid(request, 'userId');
      const data = await updateBoardMember(request.auth.userId, boardId, userId, request.body);
      response.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  },
);
boardsRouter.get('/boards/:boardId/playbook', requireAuth, async (request, response, next) => {
  try {
    const data = await getBoardPlaybook(request.auth.userId, paramUuid(request, 'boardId'));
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
        paramUuid(request, 'boardId'),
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
  (request, response, next) => {
    try {
      paramUuid(request, 'boardId');
      paramUuid(request, 'userId');
      updateBoardMemberController(request, response).catch(next);
    } catch (error) {
      next(error);
    }
  },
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

const boardMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BOARD_MEDIA_BYTES },
});

function registerBoardMediaRoutes(kind: BoardMediaKind) {
  boardsRouter.post(
    `/boards/:boardId/${kind}`,
    requireAuth,
    async (request, _response, next) => {
      await requireBoardWriteAccess(request.auth.userId, paramUuid(request, 'boardId'));
      next();
    },
    boardMediaUpload.single('file'),
    async (request, response, next) => {
      try {
        const boardId = paramUuid(request, 'boardId');
        const file = request.file;
        if (!file) {
          throw new AppError(400, 'BOARD_MEDIA_REQUIRED', 'Vui lòng chọn tệp ảnh để tải lên');
        }
        const data = await uploadBoardMedia(request.auth.userId, boardId, kind, {
          buffer: file.buffer,
          originalname: file.originalname,
          mimetype: file.mimetype,
        });
        response.status(200).json({ success: true, data });
      } catch (error) {
        next(error);
      }
    },
  );

  boardsRouter.delete(`/boards/:boardId/${kind}`, requireAuth, async (request, response, next) => {
    try {
      const boardId = paramUuid(request, 'boardId');
      const data = await deleteBoardMedia(request.auth.userId, boardId, kind);
      response.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  boardsRouter.get(
    `/boards/:boardId/${kind}/:storageKey`,
    requireAuth,
    async (request, response, next) => {
      try {
        const boardId = paramUuid(request, 'boardId');
        const storageKey = String(request.params.storageKey ?? '');
        const { content, contentType } = await getBoardMedia(
          request.auth.userId,
          boardId,
          kind,
          storageKey,
        );
        response.setHeader('Content-Type', contentType);
        response.setHeader('Content-Disposition', 'inline');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
        response.status(200).send(content);
      } catch (error) {
        next(error);
      }
    },
  );
}

registerBoardMediaRoutes('cover');
registerBoardMediaRoutes('background');
