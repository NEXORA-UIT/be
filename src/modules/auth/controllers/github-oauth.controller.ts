import type { Request, Response } from 'express';

import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import {
  githubOAuthStartSchema,
  type GitHubOAuthCallbackDto,
  type GitHubOAuthStartDto,
} from '../dto/github-oauth.schema.js';
import {
  completeGitHubOAuth,
  startGitHubOAuth,
  unlinkGitHubAccount,
} from '../services/github-oauth.service.js';
import { setRefreshTokenCookie } from './auth.controller.js';

export async function startGitHubOAuthController(request: Request, response: Response) {
  const body = (request.body ?? {}) as Partial<GitHubOAuthStartDto>;
  const rawInput =
    request.method === 'GET'
      ? {
          mode: typeof request.query.mode === 'string' ? request.query.mode : undefined,
          boardId: typeof request.query.boardId === 'string' ? request.query.boardId : undefined,
          returnTo: typeof request.query.returnTo === 'string' ? request.query.returnTo : undefined,
        }
      : {
          mode: body.mode,
          boardId: body.boardId,
          returnTo: body.returnTo,
        };

  const parsed = githubOAuthStartSchema.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    }));
    throw new AppError(400, ERROR_CODE.validation, 'Dữ liệu đầu vào không hợp lệ', details);
  }

  const result = await startGitHubOAuth({
    mode: parsed.data.mode,
    userId: request.auth?.userId,
    boardId: parsed.data.boardId,
    returnTo: parsed.data.returnTo,
  });

  response.status(200).json({ success: true, data: result });
}

export async function handleGitHubOAuthCallbackController(request: Request, response: Response) {
  const { code, state } = request.body as GitHubOAuthCallbackDto;
  const result = await completeGitHubOAuth({
    authorizationCode: code,
    loginToken: state,
    currentUserId: request.auth?.userId,
  });

  if (result.mode === 'login' && 'refreshToken' in result && result.refreshToken) {
    setRefreshTokenCookie(response, result.refreshToken);
  }

  response.status(200).json({ success: true, data: result });
}

export async function unlinkGitHubOAuthController(request: Request, response: Response) {
  const result = await unlinkGitHubAccount(request.auth.userId);
  response.status(200).json({ success: true, data: result });
}
