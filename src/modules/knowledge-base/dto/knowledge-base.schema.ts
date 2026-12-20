import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';

const uuidSchema = z.string().uuid('Invalid UUID format');

export const ragQuerySchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Question is required')
    .max(4000, 'Question must not exceed 4000 characters'),
  topK: z.number().int().min(1).max(20).optional(),
  candidateK: z.number().int().min(1).max(100).optional(),
});

export type RagQueryInput = z.infer<typeof ragQuerySchema>;

export function parseUuidParam(value: unknown, fieldName: string): string {
  const result = uuidSchema.safeParse(value);
  if (!result.success) {
    throw new AppError(400, ERROR_CODE.validation, `Invalid ${fieldName}`);
  }
  return result.data;
}

export function parseRagQueryBody(body: unknown): RagQueryInput {
  const result = ragQuerySchema.safeParse(body);
  if (!result.success) {
    throw new AppError(
      400,
      ERROR_CODE.validation,
      result.error.issues[0]?.message ?? 'Invalid RAG query payload',
      result.error.issues,
    );
  }
  return result.data;
}
