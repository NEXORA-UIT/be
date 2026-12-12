import type { Request, Response } from 'express';

import type { GitHubOAuthCallbackDto, GitHubOAuthStartDto } from '../dto/github-oauth.schema.js';
import { completeGitHubOAuth, startGitHubOAuth } from '../services/github-oauth.service.js';

export async function startGitHubOAuthController(request: Request, response: Response) {
  const queryMode = request.query.mode;
  const queryBoardId =
    typeof request.query.boardId === 'string' ? request.query.boardId : undefined;
  const queryReturnTo =
    typeof request.query.returnTo === 'string' ? request.query.returnTo : undefined;

  const body = (request.body ?? {}) as Partial<GitHubOAuthStartDto>;
  const mode = body.mode ?? (queryMode === 'connect_repo' ? 'connect_repo' : 'login');

  const result = await startGitHubOAuth({
    mode,
    userId: request.auth?.userId,
    boardId: body.boardId ?? queryBoardId,
    returnTo: body.returnTo ?? queryReturnTo,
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

  response.status(200).json({ success: true, data: result });
}
