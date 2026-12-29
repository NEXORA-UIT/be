import { z } from 'zod';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(8).max(128);

export const registerSchema = z.strictObject({
  email,
  password,
  fullName: z.string().trim().min(2).max(120),
});

export const loginSchema = z.strictObject({ email, password: z.string().min(1) });
export const refreshSchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z.strictObject({ refreshToken: z.string().min(1).optional() }),
);
export const changePasswordSchema = z.strictObject({
  oldPassword: z.string().min(1),
  newPassword: password,
});
export const forgotPasswordSchema = z.strictObject({ email });
export const resetPasswordSchema = z.strictObject({
  token: z.string().min(1),
  newPassword: password,
});
export const verifyRegistrationSchema = z.strictObject({ token: z.string().min(1) });
const localAvatarPath = z.string().regex(/^\/api\/v1\/auth\/avatars\/[0-9a-fA-F-]+$/);

export const updateProfileSchema = z
  .strictObject({
    fullName: z.string().trim().min(1).max(100).optional(),
    avatarUrl: z
      .union([z.url({ protocol: /^https?$/ }), localAvatarPath])
      .nullable()
      .optional(),
    headline: z.string().trim().max(160).nullable().optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    bio: z.string().trim().max(1000).nullable().optional(),
  })
  .refine(
    (profile) =>
      profile.fullName !== undefined ||
      profile.avatarUrl !== undefined ||
      profile.headline !== undefined ||
      profile.skills !== undefined ||
      profile.bio !== undefined,
    {
      message: 'Cần cung cấp ít nhất một trường hồ sơ để cập nhật',
    },
  );

export type RegisterDto = z.infer<typeof registerSchema>;
export type LoginDto = z.infer<typeof loginSchema>;
export type RefreshDto = z.infer<typeof refreshSchema>;
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;
export type ForgotPasswordDto = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema>;
export type VerifyRegistrationDto = z.infer<typeof verifyRegistrationSchema>;
export type UpdateProfileDto = z.infer<typeof updateProfileSchema>;
