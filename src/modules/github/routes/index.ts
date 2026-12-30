import { timingSafeEqual } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import {
  createConnection,
  deleteConnection,
  getCardGitActivity,
  handleWebhook,
  internalActivity,
  internalFile,
  internalListRepos,
  internalPullDiff,
  internalTree,
  listConnections,
  syncConnection,
} from '../services/github.service.js';

const uuid = z.string().uuid();
const createSchema = z
  .object({
    repoFullName: z.string().trim().min(3).max(200),
    personalAccessToken: z.string().trim().min(10).max(400).optional(),
    webhookSecret: z.string().trim().min(8).max(200).optional(),
  })
  .strict();

function id(request: Request, name: string) {
  const parsed = uuid.safeParse(request.params[name]);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
  return parsed.data;
}

const wrap =
  (fn: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => {
    fn(request, response).catch(next);
  };

export const githubRouter = Router();

githubRouter.post(
  '/github/webhooks',
  wrap(async (request, response) => {
    if (!Buffer.isBuffer(request.body)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Webhook body must be application/json');
    }
    const result = await handleWebhook({
      rawBody: request.body,
      event: request.header('x-github-event'),
      signature: request.header('x-hub-signature-256'),
    });
    response.json({ success: true, data: result });
  }),
);

githubRouter.get(
  '/boards/:boardId/github/connections',
  requireAuth,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await listConnections(request.auth.userId, id(request, 'boardId')),
    });
  }),
);

githubRouter.post(
  '/boards/:boardId/github/connections',
  requireAuth,
  wrap(async (request, response) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid GitHub connection payload');
    }
    const data = await createConnection(
      request.auth.userId,
      id(request, 'boardId'),
      parsed.data,
    );
    response.status(201).json({ success: true, data });
  }),
);

githubRouter.post(
  '/boards/:boardId/github/connections/:connectionId/sync',
  requireAuth,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await syncConnection(
        request.auth.userId,
        id(request, 'boardId'),
        id(request, 'connectionId'),
      ),
    });
  }),
);

githubRouter.delete(
  '/boards/:boardId/github/connections/:connectionId',
  requireAuth,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await deleteConnection(
        request.auth.userId,
        id(request, 'boardId'),
        id(request, 'connectionId'),
      ),
    });
  }),
);

githubRouter.get(
  '/cards/:cardId/git-activity',
  requireAuth,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await getCardGitActivity(request.auth.userId, id(request, 'cardId')),
    });
  }),
);

// ---- Internal API for the AI service (github_tools.py) ----

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function requireInternalServiceKey(
  request: Request,
  _response: Response,
  next: NextFunction,
) {
  const provided = request.header('x-internal-service-key')?.trim() ?? '';
  const expected = process.env.INTERNAL_SERVICE_KEY?.trim() ?? '';
  if (!provided || !expected || !safeEqual(provided, expected)) {
    next(new AppError(401, 'UNAUTHORIZED', 'Invalid internal service key'));
    return;
  }
  next();
}

export const githubInternalRouter = Router();
githubInternalRouter.use(requireInternalServiceKey);

const limitSchema = z.coerce.number().int().min(1).max(50).default(20);
const lineSchema = z.coerce.number().int().min(1).optional();
const q = (request: Request, name: string) =>
  typeof request.query[name] === 'string' ? (request.query[name] as string) : undefined;

githubInternalRouter.get(
  '/boards/:boardId/github/repos',
  wrap(async (request, response) => {
    response.json(await internalListRepos(id(request, 'boardId')));
  }),
);

githubInternalRouter.get(
  '/boards/:boardId/github/tree',
  wrap(async (request, response) => {
    response.json(
      await internalTree(id(request, 'boardId'), q(request, 'repo'), q(request, 'path') ?? ''),
    );
  }),
);

githubInternalRouter.get(
  '/boards/:boardId/github/file',
  wrap(async (request, response) => {
    const start = lineSchema.safeParse(q(request, 'start_line'));
    const end = lineSchema.safeParse(q(request, 'end_line'));
    if (!start.success || !end.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid line range');
    }
    response.json(
      await internalFile(
        id(request, 'boardId'),
        q(request, 'repo'),
        q(request, 'path'),
        start.data,
        end.data,
      ),
    );
  }),
);

githubInternalRouter.get(
  '/boards/:boardId/github/activity',
  wrap(async (request, response) => {
    const limit = limitSchema.safeParse(q(request, 'limit'));
    if (!limit.success) throw new AppError(400, 'VALIDATION_ERROR', 'limit must be 1..50');
    response.json(await internalActivity(id(request, 'boardId'), q(request, 'repo'), limit.data));
  }),
);

githubInternalRouter.get(
  '/boards/:boardId/github/pulls/:pullNumber/diff',
  wrap(async (request, response) => {
    const pullParsed = z.coerce.number().int().min(1).max(2_147_483_647).safeParse(request.params.pullNumber);
    if (!pullParsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pullNumber');
    }
    response.json(
      await internalPullDiff(id(request, 'boardId'), q(request, 'repo'), pullParsed.data),
    );
  }),
);
