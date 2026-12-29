import { SystemRole } from '@prisma/client';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import {
  assertWorkspaceOwnerOrSystemAdmin,
  deleteWorkspaceLlmConfig,
  getWorkspaceLlmConfig,
  LLM_PROVIDERS,
  testWorkspaceLlmKey,
  upsertWorkspaceLlmConfig,
} from '../services/workspace-llm.service.js';
import { validateBody } from '../../../shared/middlewares/validate-body.middleware.js';
import { inviteWorkspaceMemberSchema } from '../dto/invitation.schema.js';
import {
  createWorkspaceSchema,
  updateWorkspaceSchema,
  transferWorkspaceOwnerSchema,
} from '../dto/workspace.schema.js';
import {
  archiveWorkspaceController,
  createWorkspaceController,
  getWorkspaceController,
  leaveWorkspaceController,
  listWorkspaceMembersController,
  listWorkspacesController,
  removeWorkspaceMemberController,
  restoreWorkspaceController,
  transferWorkspaceOwnerController,
  updateWorkspaceController,
} from '../controllers/workspace.controller.js';
import {
  acceptWorkspaceInvitationController,
  cancelWorkspaceInvitationController,
  inviteWorkspaceMemberController,
  listWorkspaceInvitationsController,
  rejectWorkspaceInvitationController,
  resendWorkspaceInvitationController,
} from '../controllers/invitation.controller.js';

export const workspacesRouter = Router();
workspacesRouter.use(requireAuth);
workspacesRouter.post(
  '/:id/invitations',
  validateBody(inviteWorkspaceMemberSchema),
  inviteWorkspaceMemberController,
);
workspacesRouter.get('/:id/invitations', listWorkspaceInvitationsController);
workspacesRouter.post('/invitations/:token/accept', acceptWorkspaceInvitationController);
workspacesRouter.post('/invitations/:token/reject', rejectWorkspaceInvitationController);
workspacesRouter.post('/invitations/:id/resend', resendWorkspaceInvitationController);
workspacesRouter.delete('/:id/invitations/:invitationId', cancelWorkspaceInvitationController);
workspacesRouter.post('/', validateBody(createWorkspaceSchema), createWorkspaceController);
workspacesRouter.get('/', listWorkspacesController);
workspacesRouter.get('/:id', getWorkspaceController);
workspacesRouter.patch('/:id', validateBody(updateWorkspaceSchema), updateWorkspaceController);
workspacesRouter.patch('/:id/archive', archiveWorkspaceController);
workspacesRouter.patch('/:id/unarchive', restoreWorkspaceController);
workspacesRouter.get('/:id/members', listWorkspaceMembersController);
workspacesRouter.patch(
  '/:id/members/:userId',
  validateBody(transferWorkspaceOwnerSchema),
  transferWorkspaceOwnerController,
);
workspacesRouter.delete('/:id/members/:userId', removeWorkspaceMemberController);
workspacesRouter.post('/:id/leave', leaveWorkspaceController);

const uuidSchema = z.string().uuid();
const llmProviderSchema = z.enum(LLM_PROVIDERS);
const upsertLlmConfigSchema = z.object({
  provider: llmProviderSchema,
  fallbackProvider: llmProviderSchema.nullable().optional(),
  modelName: z.string().trim().max(120).nullable().optional(),
  fallbackModelName: z.string().trim().max(120).nullable().optional(),
  apiKey: z.string().trim().min(6).max(512).optional(),
  fallbackApiKey: z.string().trim().min(6).max(512).nullable().optional(),
  isEnabled: z.boolean().optional(),
});
const testLlmConfigSchema = z.object({
  target: z.enum(['primary', 'fallback']).optional(),
  provider: llmProviderSchema.optional(),
  apiKey: z.string().trim().min(6).max(512).optional(),
});

const wrapAsync =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

function parseWorkspaceId(req: Request): string {
  const parsed = uuidSchema.safeParse(req.params.workspaceId);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid workspaceId');
  }
  return parsed.data;
}

workspacesRouter.get(
  '/:workspaceId/llm-config',
  wrapAsync(async (req, res) => {
    const workspaceId = parseWorkspaceId(req);
    await assertWorkspaceOwnerOrSystemAdmin(
      workspaceId,
      req.auth.userId,
      req.user.systemRole as SystemRole,
    );
    const data = await getWorkspaceLlmConfig(workspaceId);
    res.json({ success: true, data });
  }),
);

workspacesRouter.put(
  '/:workspaceId/llm-config',
  wrapAsync(async (req, res) => {
    const workspaceId = parseWorkspaceId(req);
    await assertWorkspaceOwnerOrSystemAdmin(
      workspaceId,
      req.auth.userId,
      req.user.systemRole as SystemRole,
    );
    const parsed = upsertLlmConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Invalid LLM configuration payload',
        parsed.error.issues,
      );
    }
    const data = await upsertWorkspaceLlmConfig(workspaceId, req.auth.userId, parsed.data);
    res.json({ success: true, data });
  }),
);

workspacesRouter.delete(
  '/:workspaceId/llm-config',
  wrapAsync(async (req, res) => {
    const workspaceId = parseWorkspaceId(req);
    await assertWorkspaceOwnerOrSystemAdmin(
      workspaceId,
      req.auth.userId,
      req.user.systemRole as SystemRole,
    );
    await deleteWorkspaceLlmConfig(workspaceId, req.auth.userId);
    res.json({ success: true, data: { deleted: true } });
  }),
);

workspacesRouter.post(
  '/:workspaceId/llm-config/test',
  wrapAsync(async (req, res) => {
    const workspaceId = parseWorkspaceId(req);
    await assertWorkspaceOwnerOrSystemAdmin(
      workspaceId,
      req.auth.userId,
      req.user.systemRole as SystemRole,
    );
    const parsed = testLlmConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid LLM test payload', parsed.error.issues);
    }
    const data = await testWorkspaceLlmKey(workspaceId, parsed.data);
    res.json({ success: true, data });
  }),
);
