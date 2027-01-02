import type { Request, Response } from 'express';
import { z } from 'zod';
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
import {
  dismissWikiPageStale,
  getAsyncJobRunById,
  requestConvertDocumentToWikiPage,
  requestManualWikiReindex,
  requestWikiStaleCheck,
} from '../services/wiki-async.service.js';
import { queryWikiRagWithScope } from '../services/wiki-rag.service.js';
import {
  decideWikiProposal,
  listWikiPageProposals,
  requestAutoWikiUpdate,
} from '../services/wiki-hitl.service.js';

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

export async function reindexWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await requestManualWikiReindex(userId, wsId, pageId);
  response.status(202).json({ success: true, data });
}

export async function convertDocumentToWikiPageController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const docId = parseUuidParam(request.params.docId, 'docId');
  const data = await requestConvertDocumentToWikiPage(userId, wsId, docId);
  response.status(202).json({ success: true, data });
}

export async function getWikiJobController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const jobId = parseUuidParam(request.params.jobId, 'jobId');
  const data = await getAsyncJobRunById(userId, wsId, jobId);
  response.status(200).json({ success: true, data });
}

export async function dismissWikiPageStaleController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await dismissWikiPageStale(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function triggerWikiStaleCheckController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const boardIdRaw = (request.body as { boardId?: unknown } | undefined)?.boardId;
  const boardId =
    typeof boardIdRaw === 'string' && boardIdRaw.trim()
      ? parseUuidParam(boardIdRaw, 'boardId')
      : null;
  const data = await requestWikiStaleCheck(userId, wsId, boardId);
  response.status(202).json({ success: true, data });
}

export async function queryWikiRagController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const bodySchema = z.strictObject({
    question: z.string().trim().min(1).max(4000),
    pageId: z.string().uuid().optional(),
    boardId: z.string().uuid().optional(),
    topK: z.number().int().min(1).max(20).optional(),
  });
  const parsed = bodySchema.safeParse(request.body ?? {});
  if (!parsed.success) throw new AppError(400, ERROR_CODE.validation, 'Invalid Wiki RAG query');
  const body = parsed.data;
  const data = await queryWikiRagWithScope(userId, wsId, body);
  response.status(200).json({ success: true, data });
}

export async function requestAutoWikiUpdateController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await requestAutoWikiUpdate(userId, wsId, pageId);
  response.status(202).json({ success: true, data });
}

export async function listWikiPageProposalsController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const pageId = parseUuidParam(request.params.pageId, 'pageId');
  const data = await listWikiPageProposals(userId, wsId, pageId);
  response.status(200).json({ success: true, data });
}

export async function decideWikiProposalController(request: Request, response: Response) {
  const userId = getAuthUserId(request);
  const wsId = parseUuidParam(request.params.wsId, 'wsId');
  const proposalId = parseUuidParam(request.params.proposalId, 'proposalId');
  const bodySchema = z.strictObject({
    decision: z.enum(['APPROVE', 'REJECT']),
    editedPayload: z.strictObject({
      title: z.string().trim().min(1).max(200).optional(),
      proposedContentMarkdown: z.string().max(250_000).optional(),
    }).optional(),
  });
  const parsed = bodySchema.safeParse(request.body ?? {});
  if (!parsed.success) throw new AppError(400, ERROR_CODE.validation, parsed.error.issues[0]?.message ?? 'Invalid proposal decision');
  const body = parsed.data;
  const data = await decideWikiProposal(userId, wsId, proposalId, {
    decision: body.decision,
    editedPayload: body.editedPayload,
  });
  response.status(200).json({ success: true, data });
}
