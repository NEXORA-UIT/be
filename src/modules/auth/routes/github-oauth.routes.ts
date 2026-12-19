import { Router } from 'express';

import { validateBody } from '../../../shared/middlewares/validate-body.middleware.js';
import {
  handleGitHubOAuthCallbackController,
  startGitHubOAuthController,
} from '../controllers/github-oauth.controller.js';
import { githubOAuthCallbackSchema, githubOAuthStartSchema } from '../dto/github-oauth.schema.js';
import { optionalAuth } from '../middlewares/require-auth.middleware.js';
import { AUTH_ROUTE } from '../utils/auth.constants.js';

export const githubOAuthRouter = Router();

githubOAuthRouter.get(AUTH_ROUTE.githubOAuthStart, optionalAuth, startGitHubOAuthController);
githubOAuthRouter.post(
  AUTH_ROUTE.githubOAuthStart,
  optionalAuth,
  validateBody(githubOAuthStartSchema.optional()),
  startGitHubOAuthController,
);
githubOAuthRouter.post(
  AUTH_ROUTE.githubOAuthCallback,
  optionalAuth,
  validateBody(githubOAuthCallbackSchema),
  handleGitHubOAuthCallbackController,
);
