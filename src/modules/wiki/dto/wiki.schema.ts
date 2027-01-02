import { z } from 'zod';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import { FUNCTIONAL_ROLES } from '../../boards/dto/board.schema.js';

const uuidSchema = z.string().uuid();

export const WIKI_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_WIKI_SLUG_LENGTH = 160;
export const MAX_WIKI_TITLE_LENGTH = 200;

export const wikiVisibilitySchema = z.enum(['WORKSPACE', 'BOARD', 'RESTRICTED']);

export const wikiSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'Slug cannot be empty')
  .max(MAX_WIKI_SLUG_LENGTH, `Slug must not exceed ${MAX_WIKI_SLUG_LENGTH} characters`)
  .regex(WIKI_SLUG_REGEX, 'Slug must be lowercase alphanumeric separated by single hyphens');

export function parseUuidParam(raw: unknown, fieldName: string): string {
  const result = uuidSchema.safeParse(raw);
  if (!result.success) {
    throw new AppError(400, ERROR_CODE.validation, `Invalid UUID for ${fieldName}`);
  }
  return result.data;
}

export function slugifyWikiTitle(title: string): string {
  const normalized = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_WIKI_SLUG_LENGTH)
    .replace(/-+$/g, '');

  return normalized || 'page';
}

const allowedUserIdsSchema = z
  .array(uuidSchema)
  .max(500)
  .transform((ids) => Array.from(new Set(ids.map((id) => id.toLowerCase()))));

const allowedFunctionalRolesSchema = z
  .array(z.enum(FUNCTIONAL_ROLES))
  .max(FUNCTIONAL_ROLES.length)
  .transform((roles) => Array.from(new Set(roles)));

export const createWikiPageSchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_WIKI_TITLE_LENGTH),
  slug: wikiSlugSchema.optional(),
  contentMarkdown: z.string().max(250_000).optional(),
  boardId: uuidSchema.nullable().optional(),
  parentId: uuidSchema.nullable().optional(),
  visibility: wikiVisibilitySchema.optional(),
  allowedUserIds: allowedUserIdsSchema.optional(),
  allowedFunctionalRoles: allowedFunctionalRolesSchema.optional(),
  isPinned: z.boolean().optional(),
});

export const updateWikiPageSchema = z.strictObject({
  version: z.number().int().positive(),
  title: z.string().trim().min(1).max(MAX_WIKI_TITLE_LENGTH).optional(),
  slug: wikiSlugSchema.optional(),
  contentMarkdown: z.string().max(250_000).optional(),
  boardId: uuidSchema.nullable().optional(),
  parentId: uuidSchema.nullable().optional(),
  visibility: wikiVisibilitySchema.optional(),
  allowedUserIds: allowedUserIdsSchema.optional(),
  allowedFunctionalRoles: allowedFunctionalRolesSchema.optional(),
  isPinned: z.boolean().optional(),
});

export const rollbackWikiPageSchema = z.strictObject({
  targetVersion: z.number().int().positive(),
  version: z.number().int().positive().optional(),
});

export const wikiTreeQuerySchema = z.object({
  includeTrash: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  boardId: uuidSchema.optional(),
});

export type CreateWikiPageInput = z.infer<typeof createWikiPageSchema>;
export type UpdateWikiPageInput = z.infer<typeof updateWikiPageSchema>;
export type RollbackWikiPageInput = z.infer<typeof rollbackWikiPageSchema>;
export type WikiTreeQuery = z.infer<typeof wikiTreeQuerySchema>;
