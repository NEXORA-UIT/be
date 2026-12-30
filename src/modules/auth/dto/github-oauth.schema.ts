import { z } from 'zod';

export const githubOAuthStartSchema = z.strictObject({
  mode: z.enum(['login', 'connect_repo', 'link_account']).default('login'),
  boardId: z.string().uuid().optional(),
  returnTo: z
    .string()
    .max(512)
    .refine(
      (value) =>
        value.startsWith('/') &&
        !value.startsWith('//') &&
        !value.includes('\\') &&
        !/[\x00-\x1f\x7f]/.test(value),
      {
        message: 'returnTo phải là đường dẫn nội bộ bắt đầu bằng "/"',
      },
    )
    .optional(),
});

export const githubOAuthCallbackSchema = z.strictObject({
  code: z.string().min(1),
  state: z.string().min(1),
});

export type GitHubOAuthStartDto = z.infer<typeof githubOAuthStartSchema>;
export type GitHubOAuthCallbackDto = z.infer<typeof githubOAuthCallbackSchema>;
