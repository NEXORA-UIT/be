import { Router } from 'express';
import multer from 'multer';
import { AppError } from '../../../shared/errors/app.error.js';
import { validateBody } from '../../../shared/middlewares/validate-body.middleware.js';
import {
  changePasswordController,
  forgotPasswordController,
  getAvatarController,
  loginController,
  logoutAllController,
  logoutController,
  getCurrentUserController,
  updateCurrentUserController,
  uploadAvatarController,
  refreshController,
  registerController,
  resetPasswordController,
  verifyRegistrationController,
} from '../controllers/auth.controller.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
  verifyRegistrationSchema,
  updateProfileSchema,
} from '../dto/auth.schema.js';
import { requireAuth } from '../middlewares/require-auth.middleware.js';
import { AUTH_ROUTE } from '../utils/auth.constants.js';
import { googleOAuthRouter } from './google-oauth.routes.js';
import { githubOAuthRouter } from './github-oauth.routes.js';

export const authRouter = Router();

const validateRegisterBody = validateBody(registerSchema);
const validateLoginBody = validateBody(loginSchema);
const validateRefreshBody = validateBody(refreshSchema);
const validateChangePasswordBody = validateBody(changePasswordSchema);
const validateForgotPasswordBody = validateBody(forgotPasswordSchema);
const validateResetPasswordBody = validateBody(resetPasswordSchema);
const validateVerifyRegistrationBody = validateBody(verifyRegistrationSchema);
const validateUpdateProfileBody = validateBody(updateProfileSchema);

authRouter.post(AUTH_ROUTE.register, validateRegisterBody, registerController);
authRouter.post(
  AUTH_ROUTE.verifyRegistration,
  validateVerifyRegistrationBody,
  verifyRegistrationController,
);
authRouter.post(AUTH_ROUTE.login, validateLoginBody, loginController);
authRouter.post(AUTH_ROUTE.refresh, validateRefreshBody, refreshController);

authRouter.post(AUTH_ROUTE.logout, requireAuth, logoutController);
authRouter.post(AUTH_ROUTE.logoutAll, requireAuth, logoutAllController);

authRouter.get(AUTH_ROUTE.me, requireAuth, getCurrentUserController);
authRouter.patch(
  AUTH_ROUTE.me,
  requireAuth,
  validateUpdateProfileBody,
  updateCurrentUserController,
);
authRouter.post(
  AUTH_ROUTE.changePassword,
  requireAuth,
  validateChangePasswordBody,
  changePasswordController,
);
authRouter.post(AUTH_ROUTE.forgotPassword, validateForgotPasswordBody, forgotPasswordController);
authRouter.post(AUTH_ROUTE.resetPassword, validateResetPasswordBody, resetPasswordController);
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new AppError(400, 'INVALID_AVATAR_TYPE', 'Chỉ hỗ trợ ảnh PNG, JPEG, WEBP hoặc GIF'));
    }
  },
});

authRouter.post(
  AUTH_ROUTE.avatar,
  requireAuth,
  avatarUpload.single('avatar'),
  uploadAvatarController,
);
authRouter.get('/avatars/:storageKey', getAvatarController);
authRouter.use(AUTH_ROUTE.googleOAuth, googleOAuthRouter);
authRouter.use(AUTH_ROUTE.githubOAuth, githubOAuthRouter);
