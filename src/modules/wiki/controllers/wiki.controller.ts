import type { Request, Response } from 'express';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';
import {
  createWikiPageSchema,
  parseUuidParam,
  rollbackWikiPageSchema,
  updateWikiPageSchema,
  wikiTreeQuerySchema,
} from '../dto/wiki.schema.js';
import {
  createWikiPage,
  getWikiGraph,
  getWikiPageById,
  getWikiTree,
  listWikiPageVersions,
  listWikiTrash,
  restoreWikiPage,
  rollbackWikiPage,
  seedWikiStructure,
  softDeleteWikiPage,
  updateWikiPage,
} from '../services/wiki.service.js';

function getAuthUserId(request: Request): string {
  const userId = request.auth?.userId;
  if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  return userId;
}

export async function getWikiTreeController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const parsedQuery = wikiTreeQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    throw new AppError(400, ERROR_CODE.validation, 'Invalid query parameters');
  }

  const data = await getWikiTree(userId, wsId, parsedQuery.data);
  response.status(200).json({ success: true, data });
}

export async function listWikiTrashController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const data = await listWikiTrash(userId, wsId);
  response.status(200).json({ success: true, data });
}

export async function createWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const parsed = createWikiPageSchema.safeParse(request.body);
  if (!parsed.success) {
    throw new AppError(400, ERROR_CODE.validation, parsed.error.issues[0]?.message ?? 'Invalid input');
  }

  const data = await createWikiPage(userId, wsId, parsed.data);
  response.status(201).json({ success: true, data });
}

export async function getWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await getWikiPageById(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function updateWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const parsed = updateWikiPageSchema.safeParse(request.body);
  if (!parsed.success) {
    throw new AppError(400, ERROR_CODE.validation, parsed.error.issues[0]?.message ?? 'Invalid input');
  }

  const data = await updateWikiPage(userId, wsId, pageId, parsed.data);
  response.status(200).json({ success: true, data });
}

export async function deleteWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await softDeleteWikiPage(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function restoreWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await restoreWikiPage(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function listWikiPageVersionsController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await listWikiPageVersions(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function rollbackWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const parsed = rollbackWikiPageSchema.safeParse(request.body);
  if (!parsed.success) {
    throw new AppError(400, ERROR_CODE.validation, parsed.error.issues[0]?.message ?? 'Invalid input');
  }

  const data = await rollbackWikiPage(userId, wsId, pageId, parsed.data);
  response.status(200).json({ success: true, data });
}

export async function getWikiGraphController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const data = await getWikiGraph(userId, wsId);
  response.status(200).json({ success: true, data });
}

export async function seedWikiStructureController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const data = await seedWikiStructure(userId, wsId);
  response.status(200).json({ success: true, data });
}
