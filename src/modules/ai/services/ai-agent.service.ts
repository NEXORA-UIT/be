import { AiActionType, AiMessageRole, AiProposalStatus, BoardRole, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { requireBoardAccess } from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { redactSecrets } from '../../knowledge-base/utils/secret-redaction.util.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';
import { resolveWorkspaceLlmKeyForRuntime } from '../../workspaces/services/workspace-llm.service.js';
import { assertPromptSafe, scanOutputWithFirewall } from '../utils/prompt-firewall.util.js';

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
const VALID_ACTION_TYPES = new Set<string>(Object.values(AiActionType));

/**
 * Estimates USD cost per 1M tokens based on actual provider & model.
 * Returns 0 for unknown providers rather than fabricating DeepSeek rates.
 */
export function estimateLlmCostUsd(
  provider: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = model.trim().toLowerCase();

  let inputPerMillion = 0;
  let outputPerMillion = 0;

  if (normalizedProvider === 'deepseek') {
    if (normalizedModel.includes('reasoner') || normalizedModel.includes('r1')) {
      inputPerMillion = 0.55;
      outputPerMillion = 2.19;
    } else {
      inputPerMillion = 0.14;
      outputPerMillion = 0.28;
    }
  } else if (normalizedProvider === 'gemini') {
    if (normalizedModel.includes('pro')) {
      inputPerMillion = 1.25;
      outputPerMillion = 5.0;
    } else {
      // gemini-2.5-flash / gemini-2.0-flash / flash variants
      inputPerMillion = 0.15;
      outputPerMillion = 0.6;
    }
  } else if (normalizedProvider === 'openai') {
    if (normalizedModel.includes('gpt-4.1-nano')) {
      inputPerMillion = 0.1;
      outputPerMillion = 0.4;
    } else if (normalizedModel.includes('gpt-4.1-mini')) {
      inputPerMillion = 0.4;
      outputPerMillion = 1.6;
    } else if (normalizedModel.includes('gpt-4.1')) {
      inputPerMillion = 2.0;
      outputPerMillion = 8.0;
    } else if (normalizedModel.includes('o3-mini') || normalizedModel.includes('o4-mini')) {
      inputPerMillion = 1.1;
      outputPerMillion = 4.4;
    } else if (normalizedModel === 'o1' || normalizedModel.startsWith('o1-')) {
      inputPerMillion = 15.0;
      outputPerMillion = 60.0;
    } else if (normalizedModel === 'o3' || normalizedModel.startsWith('o3-')) {
      inputPerMillion = 2.0;
      outputPerMillion = 8.0;
    } else if (normalizedModel.includes('gpt-4o-mini')) {
      inputPerMillion = 0.15;
      outputPerMillion = 0.6;
    } else if (normalizedModel.includes('gpt-4o')) {
      inputPerMillion = 2.5;
      outputPerMillion = 10.0;
    } else {
      return 0;
    }
  } else {
    return 0;
  }

  return Number(
    (
      (promptTokens / 1_000_000) * inputPerMillion +
      (completionTokens / 1_000_000) * outputPerMillion
    ).toFixed(6),
  );
}

async function requireActiveBoardAiAccess(userId: string, boardId: string) {
  await assertAiEnabled();
  const access = await requireBoardAccess(userId, boardId);
  if (access.workspaceArchivedAt || access.boardArchivedAt) throw accessErrors.archived();
  if (access.isFrozen) throw accessErrors.frozen();
  return access;
}

export async function listConversations(userId: string, boardId: string) {
  await requireActiveBoardAiAccess(userId, boardId);
  return prisma.aiConversation.findMany({
    where: { boardId, userId, NOT: { title: '__KB_RAG_HISTORY__' } },
    orderBy: { updatedAt: 'desc' },
    take: 50,
    select: {
      id: true,
      boardId: true,
      userId: true,
      title: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function createConversation(userId: string, boardId: string, title?: string) {
  await requireActiveBoardAiAccess(userId, boardId);
  return prisma.aiConversation.create({
    data: { boardId, userId, title: title?.trim() || 'New conversation' },
  });
}

export async function getConversation(userId: string, boardId: string, conversationId: string) {
  await requireActiveBoardAiAccess(userId, boardId);
  const conversation = await prisma.aiConversation.findFirst({
    where: { id: conversationId, boardId, userId },
    include: {
      messages: { orderBy: { createdAt: 'asc' } },
      proposals: { orderBy: { createdAt: 'desc' } },
    },
  });
  if (!conversation) throw accessErrors.notFound('AI Conversation');
  return conversation;
}

export async function deleteConversation(userId: string, boardId: string, conversationId: string) {
  await requireActiveBoardAiAccess(userId, boardId);
  const deleted = await prisma.aiConversation.deleteMany({
    where: { id: conversationId, boardId, userId },
  });
  if (deleted.count === 0) throw accessErrors.notFound('AI Conversation');
  return { id: conversationId, deleted: true };
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactJsonValue(v);
    }
    return out;
  }
  return value;
}

export const STREAM_DLP_WINDOW_CHARS = 192;
const MAX_PEM_HOLDBACK_CHARS = 8192;
const PARTIAL_SECRET_PREFIX_RE =
  /(?:-----BEGIN(?:\s+[A-Z0-9 ]*)?$|eyJ[A-Za-z0-9_.-]*$|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]*$|gh[pousr]_[A-Za-z0-9_]*$|github_pat_[A-Za-z0-9_]*$|AKIA[0-9A-Z]*$|AIza[0-9A-Za-z_-]*$|(?:postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?):\/\/[^\s'"<>]*$)/i;

/**
 * Sliding-window DLP flusher:
 * 1. Runs `redactSecrets` on the ENTIRE `pendingWindow` BEFORE slicing so any secret
 *    spanning the flush boundary is redacted in place rather than leaking unredacted.
 * 2. Holds back incomplete PEM blocks (`-----BEGIN ...` without matching `-----END ...`)
 *    and incomplete secret/URI/canary prefixes near the flush boundary.
 */
export function flushSafeDlpStreamWindow(
  pendingWindow: string,
  minHoldbackChars: number = STREAM_DLP_WINDOW_CHARS,
): { safeChunk: string; remainingWindow: string } {
  const redacted = redactSecrets(pendingWindow);

  // Hold back incomplete PEM private key blocks until the closing marker arrives (up to safety cap)
  const pemStartIdx = redacted.indexOf('-----BEGIN ');
  if (pemStartIdx !== -1 && redacted.length - pemStartIdx < MAX_PEM_HOLDBACK_CHARS) {
    return {
      safeChunk: redacted.slice(0, pemStartIdx),
      remainingWindow: redacted.slice(pemStartIdx),
    };
  }

  // Determine required holdback (at least minHoldbackChars, or longer if canary token is longer)
  const canaryToken = process.env.NEXORA_CANARY_TOKEN?.trim() ?? '';
  const effectiveHoldback = Math.max(minHoldbackChars, canaryToken.length + 16);

  if (redacted.length <= effectiveHoldback) {
    return { safeChunk: '', remainingWindow: redacted };
  }

  let flushLen = redacted.length - effectiveHoldback;

  // Never split inside a potential secret/token/URI prefix straddling flushLen
  const prefixCandidate = redacted.slice(0, flushLen);
  const partialMatch = prefixCandidate.match(PARTIAL_SECRET_PREFIX_RE);
  if (partialMatch && partialMatch.index !== undefined) {
    flushLen = partialMatch.index;
  }

  // Also check if a non-whitespace token straddling flushLen starts with a known secret prefix
  if (flushLen > 0 && flushLen < redacted.length && !/\s/.test(redacted[flushLen - 1]!)) {
    let tokenStart = flushLen - 1;
    while (tokenStart > 0 && !/\s/.test(redacted[tokenStart - 1]!)) {
      tokenStart -= 1;
    }
    const tokenSlice = redacted.slice(tokenStart, Math.min(redacted.length, tokenStart + 64));
    if (
      /^(?:-----BEGIN|eyJ|sk-|gh[pousr]_|github_pat_|AKIA|AIza|(?:postgres|redis|mongodb))/i.test(
        tokenSlice,
      ) ||
      (canaryToken && canaryToken.startsWith(redacted.slice(tokenStart, flushLen)))
    ) {
      flushLen = tokenStart;
    }
  }

  if (flushLen <= 0) {
    return { safeChunk: '', remainingWindow: redacted };
  }

  return {
    safeChunk: redacted.slice(0, flushLen),
    remainingWindow: redacted.slice(flushLen),
  };
}

function writeSse(response: Response, event: string, data: unknown) {
  if (response.writableEnded) return;
  const serialized =
    typeof data === 'string' ? redactSecrets(data) : JSON.stringify(redactJsonValue(data));
  response.write(`event: ${event}\ndata: ${serialized}\n\n`);
}

function parseSseFrames(buffer: string): {
  frames: Array<{ event: string; data: string }>;
  rest: string;
} {
  const frames: Array<{ event: string; data: string }> = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() ?? '';

  for (const part of parts) {
    if (!part.trim()) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of part.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join('\n') });
    }
  }
  return { frames, rest };
}

type UpstreamProposal = {
  actionType?: string;
  action_type?: string;
  summary?: string;
  reason?: string;
  rationale?: string;
  assignmentWarning?: string;
  assignment_warning?: string;
  payload?: Record<string, unknown>;
  payloadJson?: Record<string, unknown>;
  targetSnapshots?: unknown;
  targetSnapshotsJson?: unknown;
};

export async function streamAgentChat(
  userId: string,
  boardId: string,
  input: {
    question: string;
    conversationId?: string;
    topK?: number;
    githubEnabled?: boolean | null;
  },
  response: Response,
  fetchImpl: typeof fetch = fetch,
) {
  const access = await requireActiveBoardAiAccess(userId, boardId);
  await assertPromptSafe(input.question, 'user', fetchImpl, {
    userId,
    workspaceId: access.workspaceId,
    boardId,
  });
  const byokConfig = await resolveWorkspaceLlmKeyForRuntime(access.workspaceId);
  const canPropose = access.role === 'OWNER' || access.role === BoardRole.PM;

  const board = await prisma.board.findUnique({
    where: { id: boardId },
    select: { workspace: { select: { domainCategory: true } } },
  });

  let conversationId = input.conversationId;
  let history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  if (conversationId) {
    const exists = await prisma.aiConversation.findFirst({
      where: { id: conversationId, boardId, userId },
      select: { id: true },
    });
    if (!exists) throw accessErrors.notFound('AI Conversation');

    const recentMessages = await prisma.aiMessage.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { role: true, content: true },
    });
    history = recentMessages
      .reverse()
      .filter((m) => m.role === AiMessageRole.USER || m.role === AiMessageRole.ASSISTANT)
      .map((m) => ({
        role: m.role === AiMessageRole.USER ? 'user' : 'assistant',
        content: m.content.slice(0, 4000),
      }));
  }

  const baseUrl = (process.env.AI_SERVICE_URL?.trim() || 'http://localhost:8000').replace(
    /\/+$/,
    '',
  );
  const apiKey = process.env.AI_SERVICE_API_KEY?.trim() || '';
  if (!apiKey) {
    throw new AppError(503, 'AI_SERVICE_UNAVAILABLE', 'AI service API key is not configured');
  }

  const abortController = new AbortController();
  response.on('close', () => {
    if (!response.writableEnded) abortController.abort();
  });

  const timeoutSignal = AbortSignal.timeout(90_000);
  const signal =
    typeof AbortSignal.any === 'function'
      ? AbortSignal.any([abortController.signal, timeoutSignal])
      : abortController.signal;

  let upstream: globalThis.Response;
  try {
    upstream = await fetchImpl(`${baseUrl}/v1/agent/chat/stream`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        question: input.question,
        board_id: boardId,
        top_k: input.topK ?? 5,
        github_enabled: input.githubEnabled ?? null,
        history,
        user_role: access.role,
        domain_category: board?.workspace.domainCategory ?? null,
        ...(byokConfig
          ? {
              llm_config: {
                provider: byokConfig.provider,
                fallback_provider: byokConfig.fallbackProvider,
                model_name: byokConfig.modelName,
                fallback_model_name: byokConfig.fallbackModelName,
                api_key: byokConfig.apiKey,
              },
            }
          : {}),
      }),
      signal,
    });
  } catch {
    throw new AppError(502, 'AI_SERVICE_UNREACHABLE', 'Unable to reach AI agent service');
  }

  if (!upstream.ok || !upstream.body) {
    const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
    throw new AppError(status, 'AI_AGENT_ERROR', `AI agent returned HTTP ${upstream.status}`);
  }

  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let donePayload: Record<string, unknown> | null = null;
  let hadError = false;
  let accumulatedDelta = '';
  let pendingStreamWindow = '';
  let streamedDeltaChars = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = parseSseFrames(buffer);
      buffer = rest;

      for (const frame of frames) {
        let parsedFrame: unknown = null;
        let isJson = false;
        try {
          parsedFrame = redactJsonValue(JSON.parse(frame.data));
          isJson = true;
        } catch {
          parsedFrame = redactSecrets(frame.data);
        }

        if (frame.event === 'done') {
          donePayload =
            isJson && parsedFrame && typeof parsedFrame === 'object'
              ? (parsedFrame as Record<string, unknown>)
              : { answer: accumulatedDelta };
          continue;
        }

        if (frame.event === 'delta' && isJson && parsedFrame && typeof parsedFrame === 'object') {
          const text = (parsedFrame as { text?: unknown }).text;
          if (typeof text === 'string' && text.length > 0) {
            accumulatedDelta += text;
            pendingStreamWindow += text;
            // Sliding-window DLP: redact the ENTIRE pendingStreamWindow before slicing,
            // holding back trailing chars and any incomplete PEM/secret prefixes.
            const { safeChunk, remainingWindow } = flushSafeDlpStreamWindow(
              pendingStreamWindow,
              STREAM_DLP_WINDOW_CHARS,
            );
            pendingStreamWindow = remainingWindow;
            if (safeChunk) {
              writeSse(response, 'delta', { text: safeChunk });
              streamedDeltaChars += safeChunk.length;
            }
          }
          continue;
        }

        writeSse(response, frame.event, parsedFrame);

        if (frame.event === 'error') {
          hadError = true;
        }
      }
    }

    if (donePayload && !hadError && !abortController.signal.aborted) {
      writeSse(response, 'status', { message: 'Verifying response safety...' });
      const rawAnswerText =
        typeof donePayload.answer === 'string' ? donePayload.answer : accumulatedDelta;
      const firewallContext = {
        userId,
        workspaceId: access.workspaceId,
        boardId,
      };
      const firewallScan = await scanOutputWithFirewall(rawAnswerText, fetchImpl, firewallContext);
      if (firewallScan.alertTriggered || firewallScan.canaryLeaked) {
        console.warn('[security] prompt-firewall output alert', {
          boardId,
          userId,
          alertTriggered: firewallScan.alertTriggered,
          canaryLeaked: firewallScan.canaryLeaked,
        });
      }
      const answerText = redactSecrets(firewallScan.redactedText);

      const scanJsonField = async <T>(field: T): Promise<T> => {
        if (field === undefined || field === null) return field;
        const serialized = JSON.stringify(field);
        const scan = await scanOutputWithFirewall(serialized, fetchImpl, firewallContext);
        if (scan.alertTriggered || scan.canaryLeaked) {
          console.warn('[security] prompt-firewall structured output alert', {
            boardId,
            userId,
            alertTriggered: scan.alertTriggered,
            canaryLeaked: scan.canaryLeaked,
          });
        }
        try {
          return redactJsonValue(JSON.parse(scan.redactedText)) as T;
        } catch {
          if (scan.alertTriggered || scan.canaryLeaked) {
            return (Array.isArray(field) ? [] : null) as T;
          }
          return redactJsonValue(field) as T;
        }
      };

      const scannedCitations = Array.isArray(donePayload.citations)
        ? await scanJsonField(donePayload.citations)
        : undefined;
      const scannedToolCalls = Array.isArray(donePayload.tool_calls)
        ? await scanJsonField(donePayload.tool_calls)
        : undefined;
      const scannedReferencedCards = Array.isArray(donePayload.referenced_cards)
        ? await scanJsonField(donePayload.referenced_cards)
        : Array.isArray(donePayload.referencedCards)
          ? await scanJsonField(donePayload.referencedCards)
          : undefined;
      const scannedExecutionSteps = Array.isArray(donePayload.execution_steps)
        ? await scanJsonField(donePayload.execution_steps)
        : Array.isArray(donePayload.executionSteps)
          ? await scanJsonField(donePayload.executionSteps)
          : undefined;
      const messageStatus =
        typeof donePayload.status === 'string' && donePayload.status.trim()
          ? donePayload.status.trim()
          : undefined;
      const rawUpstreamProposals = Array.isArray(donePayload.proposed_actions)
        ? donePayload.proposed_actions
        : Array.isArray(donePayload.proposals)
          ? donePayload.proposals
          : undefined;
      const scannedProposals = rawUpstreamProposals
        ? await scanJsonField(rawUpstreamProposals)
        : undefined;

      if (streamedDeltaChars === 0 && answerText) {
        writeSse(response, 'delta', { text: answerText });
      } else if (pendingStreamWindow) {
        const remainingSafe = redactSecrets(pendingStreamWindow);
        if (remainingSafe) {
          writeSse(response, 'delta', { text: remainingSafe });
        }
        pendingStreamWindow = '';
      }
      const safeDonePayload: Record<string, unknown> = {
        ...donePayload,
        answer: answerText,
        ...(scannedCitations !== undefined ? { citations: scannedCitations } : {}),
        ...(scannedToolCalls !== undefined ? { tool_calls: scannedToolCalls } : {}),
        ...(Array.isArray(donePayload.proposed_actions)
          ? { proposed_actions: scannedProposals ?? [] }
          : Array.isArray(donePayload.proposals)
            ? { proposals: scannedProposals ?? [] }
            : {}),
      };

      // Best-effort token & cost usage logging
      const usage =
        donePayload.usage && typeof donePayload.usage === 'object'
          ? (donePayload.usage as Record<string, unknown>)
          : null;
      const hasRealPrompt =
        typeof usage?.prompt_tokens === 'number' &&
        Number.isFinite(usage.prompt_tokens) &&
        usage.prompt_tokens >= 0;
      const hasRealCompletion =
        typeof usage?.completion_tokens === 'number' &&
        Number.isFinite(usage.completion_tokens) &&
        usage.completion_tokens >= 0;
      const isEstimatedUsage = !hasRealPrompt || !hasRealCompletion || usage?.is_estimated === true;
      const promptTokens = hasRealPrompt
        ? Math.round(usage.prompt_tokens as number)
        : Math.max(1, Math.ceil((input.question?.length ?? 0) / 4));
      const completionTokens = hasRealCompletion
        ? Math.round(usage.completion_tokens as number)
        : Math.max(1, Math.ceil(answerText.length / 4));
      const provider =
        typeof donePayload.provider === 'string' && donePayload.provider.trim()
          ? donePayload.provider.trim().toLowerCase()
          : (byokConfig?.provider ?? 'unknown');
      const model =
        typeof donePayload.model === 'string' && donePayload.model.trim()
          ? donePayload.model.trim()
          : (byokConfig?.modelName ?? 'unknown');
      const estimatedCostUsd = estimateLlmCostUsd(provider, model, promptTokens, completionTokens);

      safeDonePayload.usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        is_estimated: isEstimatedUsage,
      };

      const citations = Array.isArray(scannedCitations)
        ? (scannedCitations as Prisma.InputJsonValue)
        : Prisma.JsonNull;
      const toolCalls = Array.isArray(scannedToolCalls)
        ? (scannedToolCalls as Prisma.InputJsonValue)
        : Prisma.JsonNull;
      const referencedCards = Array.isArray(scannedReferencedCards)
        ? (scannedReferencedCards as Prisma.InputJsonValue)
        : Prisma.JsonNull;
      const executionSteps = Array.isArray(scannedExecutionSteps)
        ? (scannedExecutionSteps as Prisma.InputJsonValue)
        : Prisma.JsonNull;
      const upstreamProposals = scannedProposals ?? [];
      const rawProposals = canPropose ? (upstreamProposals as UpstreamProposal[]) : [];

      const { resolvedConversationId, assistantMessageId, proposalIds } = await prisma.$transaction(
        async (tx) => {
          let targetConversationId = conversationId;
          if (!targetConversationId) {
            const createdConv = await tx.aiConversation.create({
              data: { boardId, userId, title: input.question.slice(0, 80) },
              select: { id: true },
            });
            targetConversationId = createdConv.id;
          }
          await tx.aiMessage.create({
            data: {
              conversationId: targetConversationId,
              role: AiMessageRole.USER,
              content: input.question,
            },
          });
          const assistantMsg = await tx.aiMessage.create({
            data: {
              conversationId: targetConversationId,
              role: AiMessageRole.ASSISTANT,
              content: answerText,
              citations,
              toolCalls,
              referencedCards,
              status: messageStatus ?? null,
              executionSteps,
            },
          });
          const createdProposalIds: string[] = [];
          for (const p of rawProposals) {
            const typeCandidate = p.actionType ?? p.action_type ?? '';
            if (!VALID_ACTION_TYPES.has(typeCandidate)) continue;
            const payload = p.payloadJson ?? p.payload ?? {};
            const snapshots = p.targetSnapshotsJson ?? p.targetSnapshots ?? null;
            const rawReason =
              p.reason ??
              p.rationale ??
              (typeof payload.reason === 'string'
                ? payload.reason
                : typeof payload.rationale === 'string'
                  ? payload.rationale
                  : undefined);
            const rawAssignmentWarning =
              p.assignmentWarning ??
              p.assignment_warning ??
              (typeof payload.assignmentWarning === 'string'
                ? payload.assignmentWarning
                : typeof payload.assignment_warning === 'string'
                  ? payload.assignment_warning
                  : undefined);
            const created = await tx.aiProposal.create({
              data: {
                boardId,
                conversationId: targetConversationId,
                messageId: assistantMsg.id,
                requestedBy: userId,
                actionType: typeCandidate as AiActionType,
                status: AiProposalStatus.PENDING,
                summary: redactSecrets(p.summary ?? `AI proposed ${typeCandidate}`).slice(0, 500),
                ...(rawReason ? { reason: redactSecrets(rawReason).slice(0, 1000) } : {}),
                ...(rawAssignmentWarning
                  ? { assignmentWarning: redactSecrets(rawAssignmentWarning).slice(0, 1000) }
                  : {}),
                payloadJson: payload as Prisma.InputJsonValue,
                ...(snapshots ? { targetSnapshotsJson: snapshots as Prisma.InputJsonValue } : {}),
                expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
              },
              select: { id: true },
            });
            createdProposalIds.push(created.id);
          }
          return {
            resolvedConversationId: targetConversationId,
            assistantMessageId: assistantMsg.id,
            proposalIds: createdProposalIds,
          };
        },
      );

      try {
        await prisma.aiUsageLog.create({
          data: {
            workspaceId: access.workspaceId,
            boardId,
            userId,
            provider,
            model,
            promptTokens,
            completionTokens,
            estimatedCostUsd,
            isEstimated: isEstimatedUsage,
          },
        });
      } catch (usageError) {
        console.warn('[ai] failed to persist AiUsageLog', {
          workspaceId: access.workspaceId,
          boardId,
          userId,
          error: usageError instanceof Error ? usageError.message : String(usageError),
        });
      }

      // Emit `done` AFTER transaction commit so clients never see a committed answer that was rolled back
      writeSse(response, 'done', {
        ...safeDonePayload,
        conversationId: resolvedConversationId,
        messageId: assistantMessageId,
        proposalIds,
      });
      writeSse(response, 'persisted', {
        conversationId: resolvedConversationId,
        messageId: assistantMessageId,
        proposalIds,
      });
    }
  } catch (error) {
    if (!abortController.signal.aborted) {
      writeSse(response, 'error', {
        code: 'AI_STREAM_INTERRUPTED',
        detail: redactSecrets(error instanceof Error ? error.message : 'Stream interrupted'),
      });
    }
  } finally {
    reader.releaseLock();
    if (!response.writableEnded) response.end();
  }
}
