import { AiProposalStatus } from '@prisma/client';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import { requireAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  streamAgentChat,
} from '../services/ai-agent.service.js';
import {
  decideProposal,
  decideProposalSchema,
  getBoardProposal,
  listBoardProposals,
} from '../services/ai-proposal.service.js';
import { generateSrsSprintPlan } from '../../boards/services/board-playbook.service.js';

const uuid = z.string().uuid();
const createConvSchema = z.object({ title: z.string().trim().max(200).optional() }).strict();
const chatSchema = z.object({
  question: z.string().trim().min(1).max(16_000),
  conversationId: uuid.optional(),
  topK: z.number().int().min(1).max(20).optional(),
  githubEnabled: z.boolean().nullable().optional(),
});

function paramUuid(request: Request, name: string): string {
  const parsed = uuid.safeParse(request.params[name]);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
  return parsed.data;
}

const wrap =
  (fn: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => {
    fn(request, response).catch(next);
  };

export const aiRouter = Router();

aiRouter.get(
  '/boards/:boardId/ai/conversations',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await listConversations(request.auth.userId, paramUuid(request, 'boardId')),
    });
  }),
);

aiRouter.post(
  '/boards/:boardId/ai/conversations',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    const parsed = createConvSchema.safeParse(request.body ?? {});
    if (!parsed.success)
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid conversation payload');
    const data = await createConversation(
      request.auth.userId,
      paramUuid(request, 'boardId'),
      parsed.data.title,
    );
    response.status(201).json({ success: true, data });
  }),
);

aiRouter.get(
  '/boards/:boardId/ai/conversations/:conversationId',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await getConversation(
        request.auth.userId,
        paramUuid(request, 'boardId'),
        paramUuid(request, 'conversationId'),
      ),
    });
  }),
);

aiRouter.delete(
  '/boards/:boardId/ai/conversations/:conversationId',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await deleteConversation(
        request.auth.userId,
        paramUuid(request, 'boardId'),
        paramUuid(request, 'conversationId'),
      ),
    });
  }),
);

aiRouter.post(
  '/boards/:boardId/ai/chat',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    const parsed = chatSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid chat payload',
      );
    }
    await streamAgentChat(
      request.auth.userId,
      paramUuid(request, 'boardId'),
      parsed.data,
      response,
    );
  }),
);

const srsPlanSchema = z.object({
  documentId: uuid.optional(),
  srsText: z.string().max(20_000).optional(),
  goal: z.string().max(500).optional(),
  targetListId: uuid.optional(),
});

// LLM sprint planning is expensive: cap per authenticated user (default 5 / 10 min).
// In-process store => per-replica limit; skipped in tests like the global limiter.
const configuredSrsPlanLimit = Number(process.env.SRS_PLAN_RATE_LIMIT_MAX);
const srsPlanRateLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: Number.isSafeInteger(configuredSrsPlanLimit) && configuredSrsPlanLimit > 0
    ? configuredSrsPlanLimit
    : 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (request) => (request as Request).auth?.userId ?? 'anonymous',
  validate: { keyGeneratorIpFallback: false },
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many SRS plan requests, please try again later.',
    },
  },
});

aiRouter.post(
  '/boards/:boardId/ai/srs-plan',
  requireAuth,
  requireAiEnabled,
  srsPlanRateLimiter,
  wrap(async (request, response) => {
    const parsed = srsPlanSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid SRS plan payload',
      );
    }
    const data = await generateSrsSprintPlan(
      request.auth.userId,
      paramUuid(request, 'boardId'),
      parsed.data,
    );
    response.status(201).json({ success: true, data });
  }),
);

aiRouter.get(
  '/boards/:boardId/ai/proposals',
  requireAuth,
  wrap(async (request, response) => {
    const rawStatus =
      typeof request.query.status === 'string' ? request.query.status.toUpperCase() : undefined;
    const status =
      rawStatus && Object.values(AiProposalStatus).includes(rawStatus as AiProposalStatus)
        ? (rawStatus as AiProposalStatus)
        : undefined;
    const rawConversationId =
      typeof request.query.conversationId === 'string' ? request.query.conversationId : undefined;
    const conversationId =
      rawConversationId && uuid.safeParse(rawConversationId).success
        ? rawConversationId
        : undefined;
    const rawLimit =
      typeof request.query.limit === 'string'
        ? Number.parseInt(request.query.limit, 10)
        : undefined;
    const limit =
      rawLimit !== undefined && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(rawLimit, 100))
        : undefined;
    const rawOffset =
      typeof request.query.offset === 'string'
        ? Number.parseInt(request.query.offset, 10)
        : undefined;
    const offset =
      rawOffset !== undefined && Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : undefined;
    let cursor: string | undefined;
    if (request.query.cursor !== undefined) {
      if (
        typeof request.query.cursor !== 'string' ||
        !uuid.safeParse(request.query.cursor).success
      ) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cursor');
      }
      cursor = request.query.cursor;
    }

    response.json({
      success: true,
      data: await listBoardProposals(request.auth.userId, paramUuid(request, 'boardId'), {
        status,
        conversationId,
        limit,
        offset,
        cursor,
      }),
    });
  }),
);

aiRouter.get(
  '/boards/:boardId/ai/proposals/:proposalId',
  requireAuth,
  wrap(async (request, response) => {
    response.json({
      success: true,
      data: await getBoardProposal(
        request.auth.userId,
        paramUuid(request, 'boardId'),
        paramUuid(request, 'proposalId'),
      ),
    });
  }),
);

aiRouter.post(
  '/boards/:boardId/ai/proposals/:proposalId/decide',
  requireAuth,
  requireAiEnabled,
  wrap(async (request, response) => {
    const parsed = decideProposalSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid proposal decision payload',
      );
    }
    const headerKey = request.header('idempotency-key')?.trim();
    const result = await decideProposal(
      request.auth.userId,
      paramUuid(request, 'boardId'),
      paramUuid(request, 'proposalId'),
      {
        ...parsed.data,
        idempotencyKey: parsed.data.idempotencyKey ?? headerKey,
      },
    );
    response.json({ success: true, data: result });
  }),
);
