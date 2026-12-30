import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { parseAllowedOrigins } from '../../../app.js';
import { authConfig } from '../../../config/auth.config.js';
import { attachmentStorage } from '../../../infrastructure/storage/attachment-storage.js';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  assertValidAvatarStorageKey,
  extractLocalAvatarStorageKey,
  LOCAL_AVATAR_PREFIX,
} from '../utils/avatar-storage.util.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { oauthAccountRepository } from '../repository/oauth-account.repository.js';
import { userRepository } from '../repository/user.repository.js';
import { profile } from '../utils/user.mapper.js';
import type {
  RegisterDto,
  LoginDto,
  RefreshDto,
  ChangePasswordDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  VerifyRegistrationDto,
  UpdateProfileDto,
} from '../dto/auth.schema.js';
import { changePassword, login, updateProfile } from '../services/auth.service.js';
import { requestRegistration, verifyRegistration } from '../services/registration.service.js';
import { forgotPassword, resetPassword } from '../services/password-reset.service.js';
import { logout, logoutAll, refresh } from '../services/token.service.js';

export async function registerController(request: Request, response: Response) {
  const input = request.body as RegisterDto;
  await requestRegistration(input);
  response.status(202).json({
    success: true,
    message: 'Kiểm tra email để hoàn tất đăng ký',
  });
}

export const REFRESH_TOKEN_COOKIE_NAME = 'nexora_refresh_token';
const REFRESH_COOKIE_MAX_AGE_MS = authConfig.refreshTtlSeconds * 1000;

export function isRefreshCookieSecure(): boolean {
  const override = process.env.COOKIE_SECURE?.trim().toLowerCase();
  if (override === 'true') return true;
  if (override === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

export function setRefreshTokenCookie(response: Response, refreshToken: string): void {
  response.cookie(REFRESH_TOKEN_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: isRefreshCookieSecure(),
    sameSite: 'lax',
    path: '/api/v1/auth',
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  });
}

export function clearRefreshTokenCookie(response: Response): void {
  response.clearCookie(REFRESH_TOKEN_COOKIE_NAME, {
    httpOnly: true,
    secure: isRefreshCookieSecure(),
    sameSite: 'lax',
    path: '/api/v1/auth',
  });
}

export async function verifyRegistrationController(request: Request, response: Response) {
  const { token } = request.body as VerifyRegistrationDto;
  const tokens = await verifyRegistration(token);
  setRefreshTokenCookie(response, tokens.refreshToken);
  response.status(201).json({ success: true, data: tokens });
}

export async function loginController(request: Request, response: Response) {
  const ip = request.ip ?? 'unknown';
  const input = request.body as LoginDto;
  const tokens = await login(input, ip);
  setRefreshTokenCookie(response, tokens.refreshToken);
  response.status(200).json({ success: true, data: tokens });
}

export async function refreshController(request: Request, response: Response) {
  const bodyToken = (request.body as RefreshDto | undefined)?.refreshToken;
  const cookieToken =
    typeof request.cookies?.[REFRESH_TOKEN_COOKIE_NAME] === 'string'
      ? request.cookies[REFRESH_TOKEN_COOKIE_NAME]
      : undefined;

  // Defense-in-depth CSRF Origin check when authenticating via HttpOnly cookie
  if (!bodyToken && cookieToken) {
    const origin = request.headers.origin?.replace(/\/+$/, '');
    if (origin) {
      const allowed = parseAllowedOrigins();
      if (!allowed.includes(origin)) {
        throw new AppError(403, 'FORBIDDEN_ORIGIN', 'Origin not allowed for cookie refresh');
      }
    }
  }

  // Prefer explicit body token over cookie so a stale cookie cannot override a fresh body token
  const refreshToken = bodyToken || cookieToken;
  if (!refreshToken) {
    throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is required');
  }
  try {
    const tokens = await refresh(refreshToken);
    setRefreshTokenCookie(response, tokens.refreshToken);
    response.status(200).json({ success: true, data: tokens });
  } catch (error) {
    // Only clear the HttpOnly cookie if the failed refresh actually used the cookie (not an explicit bodyToken)
    if (!bodyToken && cookieToken) {
      clearRefreshTokenCookie(response);
    }
    throw error;
  }
}

export async function logoutController(request: Request, response: Response) {
  await logout(request.auth.refreshTokenId);
  clearRefreshTokenCookie(response);
  response.status(200).json({ success: true, data: {} });
}

export async function logoutAllController(request: Request, response: Response) {
  await logoutAll(request.auth.userId);
  clearRefreshTokenCookie(response);
  response.status(200).json({ success: true, data: {} });
}

export async function getCurrentUserController(request: Request, response: Response) {
  const oauthAccounts = await oauthAccountRepository.getOAuthAccountsSummary(request.auth.userId);
  response.status(200).json({
    success: true,
    data: {
      ...request.user,
      oauthAccounts,
    },
  });
}

export async function updateCurrentUserController(request: Request, response: Response) {
  const input = request.body as UpdateProfileDto;
  const user = await updateProfile(request.auth.userId, input);
  response.status(200).json({ success: true, data: user });
}

export async function changePasswordController(request: Request, response: Response) {
  const { oldPassword, newPassword } = request.body as ChangePasswordDto;
  await changePassword(request.auth.userId, oldPassword, newPassword);
  clearRefreshTokenCookie(response);
  response.status(200).json({ success: true, data: {} });
}

export async function forgotPasswordController(request: Request, response: Response) {
  const { email } = request.body as ForgotPasswordDto;
  await forgotPassword(email);
  response.status(200).json({ success: true, data: {} });
}

export async function resetPasswordController(request: Request, response: Response) {
  const { token, newPassword } = request.body as ResetPasswordDto;
  await resetPassword(token, newPassword);
  clearRefreshTokenCookie(response);
  response.status(200).json({ success: true, data: {} });
}

const ALLOWED_AVATAR_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export async function uploadAvatarController(request: Request, response: Response) {
  const file = request.file;
  if (!file) {
    throw new AppError(400, 'AVATAR_FILE_REQUIRED', 'Vui lòng chọn tệp ảnh đại diện');
  }

  const detectedMime = detectImageContentType(file.buffer);
  if (!ALLOWED_AVATAR_MIME_TYPES.has(detectedMime)) {
    throw new AppError(
      400,
      'INVALID_AVATAR_TYPE',
      'Chỉ hỗ trợ ảnh PNG, JPEG, WEBP hoặc GIF hợp lệ',
    );
  }

  const storageKey = randomUUID();
  await attachmentStorage.put(file.buffer, {
    storageKey,
    contentType: detectedMime,
    fileName: file.originalname || 'avatar.png',
  });

  const avatarUrl = `${LOCAL_AVATAR_PREFIX}${storageKey}`;
  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const userId = request.auth.userId;
      const [current] = await tx.$queryRaw<{ avatarUrl: string | null }[]>`
        SELECT "avatarUrl" FROM "User" WHERE id = ${userId}::uuid FOR UPDATE
      `;
      const user = await tx.user.update({ where: { id: userId }, data: { avatarUrl } });
      const previousAvatarKey = extractLocalAvatarStorageKey(current?.avatarUrl);
      if (previousAvatarKey && current?.avatarUrl) {
        const references = await tx.user.count({ where: { avatarUrl: current.avatarUrl } });
        if (references === 0) {
          await tx.pendingObjectCleanup.upsert({
            where: { storageKey: previousAvatarKey },
            create: { storageKey: previousAvatarKey },
            update: {},
          });
        }
      }
      return user;
    });
  } catch (error) {
    try {
      await attachmentStorage.delete(storageKey);
    } catch {
      await prisma.pendingObjectCleanup
        .upsert({ where: { storageKey }, create: { storageKey }, update: {} })
        .catch(() => console.error('Could not queue avatar upload cleanup'));
    }
    throw error;
  }

  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.status(200).json({ success: true, data: profile(updated) });
}

function detectImageContentType(buffer: Buffer): string {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  const gifSignature = buffer.subarray(0, 6).toString('ascii');
  if (gifSignature === 'GIF87a' || gifSignature === 'GIF89a') {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return 'application/octet-stream';
}

export async function getAvatarController(request: Request, response: Response) {
  const storageKey = String(request.params.storageKey ?? '');
  try {
    assertValidAvatarStorageKey(storageKey);
  } catch {
    throw new AppError(404, 'AVATAR_NOT_FOUND', 'Không tìm thấy ảnh đại diện');
  }

  try {
    const owner = await prisma.user.findFirst({
      where: { avatarUrl: `${LOCAL_AVATAR_PREFIX}${storageKey}` },
      select: { id: true },
    });
    if (!owner) throw new AppError(404, 'AVATAR_NOT_FOUND', 'Không tìm thấy ảnh đại diện');
    const content = await attachmentStorage.get(storageKey);
    const mimeType = detectImageContentType(content);
    if (!ALLOWED_AVATAR_MIME_TYPES.has(mimeType)) {
      throw new AppError(404, 'AVATAR_NOT_FOUND', 'Không tìm thấy ảnh đại diện');
    }
    response.type(mimeType);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.status(200).send(content);
  } catch {
    throw new AppError(404, 'AVATAR_NOT_FOUND', 'Không tìm thấy ảnh đại diện');
  }
}
