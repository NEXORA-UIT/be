import { broadcastAiProposalUpdated } from './ai-proposal.service.js';
import { AiActionType, AiMessageRole, AiProposalStatus, BoardRole, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { requireBoardAccess } from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import {
  PEM_HEADER_PATTERN,
  PEM_LABEL_SEPARATOR,
  SECRET_TOKEN_HINT_RE,
  SECRET_URI_HINT_RE,
  redactSecrets,
} from '../../knowledge-base/utils/secret-redaction.util.js';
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
  thoughtsTokens: number = 0,
): number {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = model.trim().toLowerCase();
  const billableOutputTokens =
    normalizedProvider === 'gemini'
      ? completionTokens + Math.max(0, thoughtsTokens)
      : completionTokens;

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
    } else if (normalizedModel.includes('o1-mini')) {
      inputPerMillion = 1.1;
      outputPerMillion = 4.4;
    } else if (normalizedModel.includes('o1-pro')) {
      inputPerMillion = 150.0;
      outputPerMillion = 600.0;
    } else if (normalizedModel.includes('o3-pro')) {
      inputPerMillion = 20.0;
      outputPerMillion = 80.0;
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
      (billableOutputTokens / 1_000_000) * outputPerMillion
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
    where: { boardId, userId, OR: [{ title: null }, { NOT: { title: '__KB_RAG_HISTORY__' } }] },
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

export async function getConversation(
  userId: string,
  boardId: string,
  conversationId: string,
  options?: { proposalStatus?: AiProposalStatus },
) {
  await requireActiveBoardAiAccess(userId, boardId);
  const exists = await prisma.aiConversation.findFirst({
    where: {
      id: conversationId,
      boardId,
      userId,
      OR: [{ title: null }, { NOT: { title: '__KB_RAG_HISTORY__' } }],
    },
    select: { id: true },
  });
  if (!exists) throw accessErrors.notFound('AI Conversation');

  // Lazy expiry: mark overdue PENDING proposals as EXPIRED before returning
  const expired = await prisma.aiProposal.updateManyAndReturn({
    where: {
      conversationId,
      status: AiProposalStatus.PENDING,
      expiresAt: { lte: new Date() },
    },
    data: { status: AiProposalStatus.EXPIRED },
    select: { id: true, requestedBy: true, actionType: true },
  });
  for (const proposal of expired) {
    await broadcastAiProposalUpdated(boardId, proposal.requestedBy, {
      proposalId: proposal.id,
      status: AiProposalStatus.EXPIRED,
      actionType: proposal.actionType,
      conversationId,
    });
  }

  const conversation = await prisma.aiConversation.findFirst({
    where: { id: conversationId, boardId, userId },
    include: {
      messages: { orderBy: { createdAt: 'asc' } },
      proposals: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!conversation) throw accessErrors.notFound('AI Conversation');

  const proposalIdsByMessageId = new Map<string, string[]>();
  for (const proposal of conversation.proposals) {
    if (!proposal.messageId) continue;
    const list = proposalIdsByMessageId.get(proposal.messageId);
    if (list) {
      list.push(proposal.id);
    } else {
      proposalIdsByMessageId.set(proposal.messageId, [proposal.id]);
    }
  }

  return {
    ...conversation,
    proposals: conversation.proposals.filter(
      (proposal) => !options?.proposalStatus || proposal.status === options.proposalStatus,
    ),
    messages: conversation.messages.map((msg) => ({
      ...msg,
      proposalIds: proposalIdsByMessageId.get(msg.id) ?? [],
    })),
  };
}

export async function deleteConversation(userId: string, boardId: string, conversationId: string) {
  await requireActiveBoardAiAccess(userId, boardId);
  const deleted = await prisma.aiConversation.deleteMany({
    where: {
      id: conversationId,
      boardId,
      userId,
      OR: [{ title: null }, { NOT: { title: '__KB_RAG_HISTORY__' } }],
    },
  });
  if (deleted.count === 0) throw accessErrors.notFound('AI Conversation');
  return { id: conversationId, deleted: true };
}

function sanitizeGithubUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s|[\p{Cc}]/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'github.com' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      !/^https:\/\/github\.com(?::443)?(?:[/?#]|$)/i.test(trimmed)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface SanitizedGithubReference {
  label: string;
  kind: string;
  repo: string;
  url: string | null;
  path?: string;
  ref?: string;
  title?: string;
  identifier?: string;
}

function redactJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecrets(k)] = redactJsonValue(v);
    }
    return out;
  }
  return value;
}

export const STREAM_DLP_WINDOW_CHARS = 192;
const MAX_NON_PEM_HOLDBACK_CHARS = 4096;
const PEM_BEGIN_RE = new RegExp(
  `-----BEGIN${PEM_LABEL_SEPARATOR}${PEM_HEADER_PATTERN}PRIVATE KEY(?: BLOCK)?-----`,
  'i',
);
const PEM_END_RE = new RegExp(
  `-----END${PEM_LABEL_SEPARATOR}${PEM_HEADER_PATTERN}PRIVATE KEY(?: BLOCK)?-----`,
  'i',
);
// Max chars a `-----BEGIN <header>` may span before we stop treating it as a pending PEM header.
const MAX_PEM_HEADER_SPAN = 1_100;

/**
 * Returns the largest cut position <= `cut` that does not split any occurrence of the canary
 * token (full, possibly containing spaces) across the flush boundary. Occurrences fully before
 * `cut` are redacted normally by `redactSecrets`.
 */
function clampCutForCanary(buffer: string, cut: number, canaryToken: string): number {
  if (!canaryToken || cut <= 0) return cut;
  let result = cut;
  let from = Math.max(0, cut - canaryToken.length);
  for (;;) {
    const idx = buffer.indexOf(canaryToken, from);
    if (idx === -1 || idx >= result) break;
    if (idx + canaryToken.length > result) result = idx;
    from = idx + 1;
  }
  // A partial canary prefix at the very end of the flushed region could continue in the tail.
  const head = buffer.slice(0, result);
  const maxOverlap = Math.min(canaryToken.length - 1, result);
  for (let len = maxOverlap; len >= 1; len--) {
    if (head.endsWith(canaryToken.slice(0, len))) {
      result -= len;
      break;
    }
  }
  return result;
}

function findPartialPemBeginHoldbackIndex(buffer: string): number {
  const marker = '-----begin';
  const lower = buffer.toLowerCase();
  const beginIdx = lower.lastIndexOf(marker);
  if (beginIdx !== -1) {
    const rest = buffer.slice(beginIdx + marker.length);
    // Header already closed with `-----`: it is only a PRIVATE KEY header if PEM_BEGIN_RE matched
    // (handled earlier). Public blocks (CERTIFICATE, PUBLIC KEY...) must flow through.
    if (rest.includes('-----')) return -1;
    // Unclosed header: hold back only while it can still become `... PRIVATE KEY-----`.
    return rest.length <= MAX_PEM_HEADER_SPAN ? beginIdx : -1;
  }
  // Only hold back a trailing prefix of `-----begin` (never standalone markdown `-----` mid-text)
  const maxLen = Math.min(marker.length - 1, lower.length);
  for (let len = maxLen; len >= 1; len--) {
    if (lower.endsWith(marker.slice(0, len))) {
      return lower.length - len;
    }
  }
  return -1;
}

/**
 * Stateful streaming DLP redactor.
 * Invariant: NEVER overwrites the raw holdback buffer with already-redacted text.
 * - Only flushes complete whitespace-delimited prefixes while keeping trailing raw bytes untouched,
 *   so partial secret prefixes (`sk-proj-`, `ghp_`, `AIza`, `eyJ...`, `postgres://`) are never
 *   replaced before their full tail arrives.
 * - Enters `inPemBlock` on case-insensitive `-----BEGIN ... PRIVATE KEY-----` and discards ALL
 *   bytes (even > 8,192 chars) until `-----END ... PRIVATE KEY-----` or EOF, emitting `[REDACTED]`.
 * - Bounds non-PEM holdback memory: if a single non-whitespace token exceeds `MAX_NON_PEM_HOLDBACK_CHARS`
 *   and looks like a secret, enters `inSecretToken` and swallows until whitespace, emitting `[REDACTED]`.
 */
export function createDlpStreamRedactor(minHoldbackChars: number = STREAM_DLP_WINDOW_CHARS) {
  let rawBuffer = '';
  let inPemBlock = false;
  let pemTail = '';
  let inSecretToken = false;

  const push = (chunk: string): string => {
    if (!chunk) return '';
    let out = '';
    let input = chunk;

    while (input.length > 0) {
      if (inPemBlock) {
        const combined = pemTail + input;
        const endMatch = PEM_END_RE.exec(combined);
        if (endMatch) {
          out += '[REDACTED]';
          inPemBlock = false;
          pemTail = '';
          input = combined.slice(endMatch.index + endMatch[0].length);
          continue;
        }
        // Keep a bounded suffix to detect split -----END ... PRIVATE KEY----- without unbounded RAM
        pemTail = combined.slice(-(MAX_PEM_HEADER_SPAN + 40));
        return out;
      }

      if (inSecretToken) {
        const wsIdx = input.search(/\s/);
        if (wsIdx === -1) {
          return out;
        }
        inSecretToken = false;
        input = input.slice(wsIdx);
        continue;
      }

      rawBuffer += input;
      input = '';

      // Check for PEM start (case-insensitive) anywhere in rawBuffer
      const pemBegin = PEM_BEGIN_RE.exec(rawBuffer);
      if (pemBegin) {
        const pemStartIdx = pemBegin.index;
        if (pemStartIdx > 0) {
          out += redactSecrets(rawBuffer.slice(0, pemStartIdx));
        }
        const pemRest = rawBuffer.slice(pemStartIdx + pemBegin[0].length);
        rawBuffer = '';
        inPemBlock = true;
        pemTail = '';
        input = pemRest;
        continue;
      }

      // Check for partial `-----begin` prefix near end of rawBuffer (ignores standalone markdown `-----`)
      const partialBeginIdx = findPartialPemBeginHoldbackIndex(rawBuffer);
      const canaryToken = process.env.NEXORA_CANARY_TOKEN?.trim() ?? '';
      const effectiveHoldback = Math.max(minHoldbackChars, canaryToken.length + 16);

      if (rawBuffer.length <= effectiveHoldback) {
        break;
      }

      const maxFlushPos = rawBuffer.length - effectiveHoldback;
      // Find the last whitespace character at or before maxFlushPos so we NEVER split a token mid-secret
      let cutPos = -1;
      for (let i = maxFlushPos; i >= 0; i--) {
        if (/\s/.test(rawBuffer[i]!)) {
          cutPos = i + 1; // include the whitespace in the flushed prefix
          break;
        }
      }

      if (partialBeginIdx !== -1 && cutPos > partialBeginIdx) {
        cutPos = partialBeginIdx;
      }
      // Never split a (possibly space-containing) canary across the flush boundary
      cutPos = clampCutForCanary(rawBuffer, cutPos, canaryToken);

      if (cutPos > 0) {
        const prefix = rawBuffer.slice(0, cutPos);
        rawBuffer = rawBuffer.slice(cutPos);
        out += redactSecrets(prefix);
      } else if (rawBuffer.length > MAX_NON_PEM_HOLDBACK_CHARS) {
        // Huge single non-whitespace token exceeding the cap.
        // Secret-token / URI hints are ALWAYS checked first (even when a canary is also present),
        // so a secret tail can never ride along with a canary.
        if (SECRET_TOKEN_HINT_RE.test(rawBuffer) || SECRET_URI_HINT_RE.test(rawBuffer)) {
          out += '[REDACTED]';
          rawBuffer = '';
          inSecretToken = true;
        } else {
          // Not secret-looking: flush all but the holdback, never splitting a canary
          // (full or partial occurrence) across the boundary.
          let safeCut = clampCutForCanary(
            rawBuffer,
            rawBuffer.length - effectiveHoldback,
            canaryToken,
          );
          if (partialBeginIdx !== -1 && safeCut > partialBeginIdx) safeCut = partialBeginIdx;
          if (safeCut > 0) {
            const safePrefix = rawBuffer.slice(0, safeCut);
            rawBuffer = rawBuffer.slice(safeCut);
            out += redactSecrets(safePrefix);
          }
        }
      }
    }

    return out;
  };

  const finalize = (scannedTail?: string): string => {
    let out = '';
    if (inPemBlock) {
      out += '[REDACTED]';
      inPemBlock = false;
      pemTail = '';
    }
    if (rawBuffer.length > 0) {
      out += redactSecrets(scannedTail ?? rawBuffer);
      rawBuffer = '';
    }
    inSecretToken = false;
    return out;
  };

  // Raw (not yet emitted) holdback bytes; '' while inside a PEM block / swallowed secret token
  const peekPending = (): string => (inPemBlock || inSecretToken ? '' : rawBuffer);

  const reset = (): void => {
    rawBuffer = '';
    inPemBlock = false;
    pemTail = '';
    inSecretToken = false;
  };

  return { push, finalize, peekPending, reset };
}

class CanaryLeakError extends Error {
  constructor() {
    super('CANARY_LEAK_DETECTED');
    this.name = 'CanaryLeakError';
  }
}

const CANARY_BLOCK_EVENT = {
  code: 'CANARY_LEAK_DETECTED',
  detail: 'Response was blocked by Nexora Prompt Security Firewall.',
};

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
      where: {
        id: conversationId,
        boardId,
        userId,
        OR: [{ title: null }, { NOT: { title: '__KB_RAG_HISTORY__' } }],
      },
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
                ...(byokConfig.fallbackApiKey
                  ? { fallback_api_key: byokConfig.fallbackApiKey }
                  : {}),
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
    let errorCode = 'AI_AGENT_ERROR';
    let errorMessage = `AI agent returned HTTP ${upstream.status}`;
    try {
      const payload = (await upstream.json()) as {
        detail?: { code?: unknown; message?: unknown } | string;
      };
      if (
        payload.detail &&
        typeof payload.detail === 'object' &&
        (payload.detail.code === 'KB_REINDEX_REQUIRED' || payload.detail.code === 'KB_REINDEXING')
      ) {
        errorCode = payload.detail.code;
        if (typeof payload.detail.message === 'string' && payload.detail.message.trim()) {
          errorMessage = payload.detail.message;
        }
      }
    } catch {
      // Fall back to generic HTTP status message when upstream body is not JSON.
    }
    throw new AppError(status, errorCode, errorMessage);
  }

  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const failClosedFirewall =
    Boolean(process.env.PROMPT_FIREWALL_URL?.trim()) &&
    process.env.PROMPT_FIREWALL_FAIL_CLOSED?.toLowerCase() === 'true';
  const dlpStreamer = createDlpStreamRedactor(STREAM_DLP_WINDOW_CHARS);
  let buffer = '';
  let donePayload: Record<string, unknown> | null = null;
  let hadError = false;
  let accumulatedDelta = '';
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
          parsedFrame = JSON.parse(frame.data);
          isJson = true;
        } catch {
          parsedFrame = redactSecrets(frame.data);
        }

        if (frame.event === 'done') {
          // Keep raw `done` payload unredacted until `scanOutputWithFirewall` inspects it,
          // otherwise pre-redaction masks canary tokens and disables CANARY_LEAK_DETECTED abort.
          donePayload =
            isJson && parsedFrame && typeof parsedFrame === 'object'
              ? (parsedFrame as Record<string, unknown>)
              : { answer: accumulatedDelta };
          continue;
        }

        if (frame.event === 'replace') {
          dlpStreamer.reset();
          accumulatedDelta = '';
          streamedDeltaChars = 0;

          const rawReplaceObj =
            isJson && parsedFrame && typeof parsedFrame === 'object'
              ? (parsedFrame as Record<string, unknown>)
              : null;
          const requestId =
            typeof rawReplaceObj?.requestId === 'string'
              ? rawReplaceObj.requestId
              : typeof rawReplaceObj?.request_id === 'string'
                ? rawReplaceObj.request_id
                : undefined;
          const rawReplaceText =
            typeof rawReplaceObj?.text === 'string'
              ? rawReplaceObj.text
              : typeof parsedFrame === 'string'
                ? parsedFrame
                : '';

          let safeReplaceText = '';
          if (rawReplaceText.length > 0) {
            const replaceScan = await scanOutputWithFirewall(rawReplaceText, fetchImpl, {
              userId,
              workspaceId: access.workspaceId,
              boardId,
            });
            if (replaceScan.canaryLeaked) {
              console.warn('[security] prompt-firewall replace CANARY_LEAK detected — aborting', {
                boardId,
                userId,
              });
              writeSse(response, 'error', CANARY_BLOCK_EVENT);
              hadError = true;
              return;
            }
            if (replaceScan.alertTriggered) {
              console.warn('[security] prompt-firewall replace output alert', { boardId, userId });
            }
            safeReplaceText = redactSecrets(replaceScan.redactedText);
            accumulatedDelta = safeReplaceText;
            streamedDeltaChars = safeReplaceText.length;
          }

          writeSse(response, 'replace', {
            ...(requestId ? { requestId } : {}),
            text: safeReplaceText,
          });
          continue;
        }

        if (frame.event === 'delta' && isJson && parsedFrame && typeof parsedFrame === 'object') {
          const text = (parsedFrame as { text?: unknown }).text;
          if (typeof text === 'string' && text.length > 0) {
            accumulatedDelta += text;
            // When PROMPT_FIREWALL_FAIL_CLOSED=true, buffer until sidecar scan succeeds
            // so 0 unverified bytes are streamed if the sidecar is unavailable.
            if (!failClosedFirewall) {
              const safeChunk = dlpStreamer.push(text);
              if (safeChunk) {
                writeSse(response, 'delta', { text: safeChunk });
                streamedDeltaChars += safeChunk.length;
              }
            }
          }
          continue;
        }

        writeSse(response, frame.event, isJson ? redactJsonValue(parsedFrame) : parsedFrame);

        if (frame.event === 'error') {
          hadError = true;
        }
      }
    }

    if (donePayload && !hadError && !abortController.signal.aborted) {
      writeSse(response, 'status', { message: 'Verifying response safety...' });
      const rawAnswerText =
        typeof donePayload.answer === 'string' && donePayload.answer.trim()
          ? donePayload.answer
          : accumulatedDelta;
      const firewallContext = {
        userId,
        workspaceId: access.workspaceId,
        boardId,
      };
      const firewallScan = await scanOutputWithFirewall(rawAnswerText, fetchImpl, firewallContext);
      if (firewallScan.canaryLeaked) {
        console.warn('[security] prompt-firewall CANARY_LEAK detected — aborting stream', {
          boardId,
          userId,
        });
        writeSse(response, 'error', {
          ...CANARY_BLOCK_EVENT,
        });
        return;
      }
      if (firewallScan.alertTriggered) {
        console.warn('[security] prompt-firewall output alert', {
          boardId,
          userId,
          alertTriggered: firewallScan.alertTriggered,
        });
      }
      const answerText = redactSecrets(firewallScan.redactedText);

      // Fail-open streaming: the last held-back raw bytes were never scanned by the firewall.
      // Scan them now so the flushed tail uses firewall.redactedText (and aborts on canary leak).
      let scannedTail: string | undefined;
      if (!failClosedFirewall && streamedDeltaChars > 0) {
        const pendingRaw = dlpStreamer.peekPending();
        if (pendingRaw) {
          const tailScan = await scanOutputWithFirewall(pendingRaw, fetchImpl, firewallContext);
          if (tailScan.canaryLeaked) {
            console.warn('[security] prompt-firewall tail CANARY_LEAK detected — aborting stream', {
              boardId,
              userId,
            });
            writeSse(response, 'error', CANARY_BLOCK_EVENT);
            return;
          }
          scannedTail = tailScan.redactedText;
        }
      }

      const structuredScanSignal = AbortSignal.any([
        abortController.signal,
        AbortSignal.timeout(3_000),
      ]);
      const scanStructuredText = async (text: string): Promise<string> => {
        abortController.signal.throwIfAborted();
        const scan = await scanOutputWithFirewall(
          text,
          fetchImpl,
          firewallContext,
          structuredScanSignal,
        );
        abortController.signal.throwIfAborted();
        if (scan.canaryLeaked) {
          console.warn('[security] prompt-firewall structured CANARY_LEAK detected — aborting', {
            boardId,
            userId,
          });
          throw new CanaryLeakError();
        }
        if (scan.alertTriggered) {
          console.warn('[security] prompt-firewall structured output alert', {
            boardId,
            userId,
            alertTriggered: scan.alertTriggered,
          });
        }
        return scan.redactedText;
      };

      const scanJsonField = async <T>(field: T): Promise<T> => {
        const serialized = JSON.stringify(field);
        const scanned = await scanStructuredText(serialized);
        try {
          return redactJsonValue(JSON.parse(scanned)) as T;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }

        // Some firewall substitutions break JSON escaping. Scan original string values
        // with the same deadline and bound the number of outstanding requests.
        const jobs: Array<() => Promise<void>> = [];
        const visit = (value: unknown, assign: (value: unknown) => void): void => {
          if (typeof value === 'string') {
            jobs.push(async () => assign(redactSecrets(await scanStructuredText(value))));
          } else if (Array.isArray(value)) {
            const out = new Array<unknown>(value.length);
            assign(out);
            value.forEach((item, index) => visit(item, (safe) => (out[index] = safe)));
          } else if (value && typeof value === 'object') {
            const out: Record<string, unknown> = Object.create(null);
            assign(out);
            for (const [key, item] of Object.entries(value)) {
              visit(item, (safe) => (out[redactSecrets(key)] = safe));
            }
          } else {
            assign(value);
          }
        };

        let output: unknown;
        visit(field, (value) => (output = value));
        let nextJob = 0;
        await Promise.all(
          Array.from({ length: Math.min(4, jobs.length) }, async () => {
            while (nextJob < jobs.length) {
              const job = jobs[nextJob++]!;
              await job();
            }
          }),
        );
        return output as T;
      };

      const sanitizeGithubReferences = (refs: unknown[]): SanitizedGithubReference[] => {
        const out: SanitizedGithubReference[] = [];
        for (const item of refs) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label : '';
          const kind = typeof rec.kind === 'string' ? rec.kind : '';
          const rawRepo =
            typeof rec.repo === 'string'
              ? rec.repo
              : typeof rec.repository === 'string'
                ? rec.repository
                : '';
          const repo = rawRepo;
          const url = sanitizeGithubUrl(rec.url);
          const entry: SanitizedGithubReference = { label, kind, repo, url };
          if (typeof rec.path === 'string' && rec.path.trim()) {
            entry.path = rec.path;
          }
          if (typeof rec.ref === 'string' && rec.ref.trim()) {
            entry.ref = rec.ref;
          }
          if (typeof rec.title === 'string' && rec.title.trim()) {
            entry.title = rec.title;
          }
          if (typeof rec.identifier === 'string' && rec.identifier.trim()) {
            entry.identifier = rec.identifier;
          }
          out.push(entry);
        }
        return out;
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
      const rawGithubReferences = Array.isArray(donePayload.github_references)
        ? donePayload.github_references
        : Array.isArray(donePayload.githubReferences)
          ? donePayload.githubReferences
          : undefined;
      const scannedGithubReferences = rawGithubReferences
        ? sanitizeGithubReferences(await scanJsonField(rawGithubReferences))
        : undefined;
      const scannedExecutionSteps = Array.isArray(donePayload.execution_steps)
        ? await scanJsonField(donePayload.execution_steps)
        : Array.isArray(donePayload.executionSteps)
          ? await scanJsonField(donePayload.executionSteps)
          : undefined;
      const rawUpstreamProposals = Array.isArray(donePayload.proposed_actions)
        ? donePayload.proposed_actions
        : Array.isArray(donePayload.proposals)
          ? donePayload.proposals
          : undefined;
      const scannedProposals = canPropose && rawUpstreamProposals
        ? await scanJsonField(rawUpstreamProposals)
        : undefined;

      // Every remaining upstream field in `done` is scanned + redacted too (never spread raw).
      const KNOWN_DONE_KEYS = new Set([
        'answer',
        'citations',
        'tool_calls',
        'referenced_cards',
        'referencedCards',
        'github_references',
        'githubReferences',
        'execution_steps',
        'executionSteps',
        'proposed_actions',
        'proposals',
        'usage',
      ]);
      const extraDoneFields = Object.fromEntries(
        Object.entries(donePayload).filter(([key]) => !KNOWN_DONE_KEYS.has(key)),
      );
      const scannedExtraFields =
        Object.keys(extraDoneFields).length > 0
          ? ((await scanJsonField(extraDoneFields)) ?? {})
          : {};

      if (abortController.signal.aborted) {
        return;
      }

      const messageStatus =
        typeof scannedExtraFields.status === 'string' && scannedExtraFields.status.trim()
          ? scannedExtraFields.status.trim()
          : undefined;

      const safeDonePayload: Record<string, unknown> = {
        ...scannedExtraFields,
        answer: answerText,
        ...(scannedReferencedCards !== undefined
          ? {
              [Array.isArray(donePayload.referenced_cards)
                ? 'referenced_cards'
                : 'referencedCards']: scannedReferencedCards,
            }
          : {}),
        ...(scannedGithubReferences !== undefined
          ? { githubReferences: scannedGithubReferences }
          : {}),
        ...(scannedExecutionSteps !== undefined
          ? {
              [Array.isArray(donePayload.execution_steps) ? 'execution_steps' : 'executionSteps']:
                scannedExecutionSteps,
            }
          : {}),
        ...(scannedCitations !== undefined ? { citations: scannedCitations } : {}),
        ...(scannedToolCalls !== undefined ? { tool_calls: scannedToolCalls } : {}),
        ...(canPropose
          ? Array.isArray(donePayload.proposed_actions)
            ? { proposed_actions: scannedProposals ?? [] }
            : Array.isArray(donePayload.proposals)
              ? { proposals: scannedProposals ?? [] }
              : {}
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
      const hasRealThoughts =
        typeof usage?.thoughts_tokens === 'number' &&
        Number.isFinite(usage.thoughts_tokens) &&
        usage.thoughts_tokens >= 0;
      const isEstimatedUsage = !hasRealPrompt || !hasRealCompletion || usage?.is_estimated === true;
      const promptTokens = hasRealPrompt
        ? Math.round(usage.prompt_tokens as number)
        : Math.max(1, Math.ceil((input.question?.length ?? 0) / 4));
      const completionTokens = hasRealCompletion
        ? Math.round(usage.completion_tokens as number)
        : Math.max(1, Math.ceil(answerText.length / 4));
      const thoughtsTokens = hasRealThoughts ? Math.round(usage.thoughts_tokens as number) : 0;
      const totalTokens =
        typeof usage?.total_tokens === 'number' &&
        Number.isFinite(usage.total_tokens) &&
        usage.total_tokens >= promptTokens + completionTokens + thoughtsTokens
          ? Math.round(usage.total_tokens)
          : promptTokens + completionTokens + thoughtsTokens;
      const provider =
        typeof scannedExtraFields.provider === 'string' && scannedExtraFields.provider.trim()
          ? scannedExtraFields.provider.trim().toLowerCase()
          : (byokConfig?.provider ?? 'unknown');
      const model =
        typeof scannedExtraFields.model === 'string' && scannedExtraFields.model.trim()
          ? scannedExtraFields.model.trim()
          : (byokConfig?.modelName ?? 'unknown');
      const estimatedCostUsd = estimateLlmCostUsd(
        provider,
        model,
        promptTokens,
        completionTokens,
        thoughtsTokens,
      );

      safeDonePayload.usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        ...(hasRealThoughts ? { thoughts_tokens: thoughtsTokens } : {}),
        total_tokens: totalTokens,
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
      const githubReferences = Array.isArray(scannedGithubReferences)
        ? (scannedGithubReferences as unknown as Prisma.InputJsonValue)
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
              content: redactSecrets(input.question),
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
              githubReferences,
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
          error: redactSecrets(
            usageError instanceof Error ? usageError.message : String(usageError),
          ),
        });
      }

      // Flush any remaining safe tail AFTER DB commit & firewall verification
      if (streamedDeltaChars === 0 && answerText) {
        writeSse(response, 'delta', { text: answerText });
      } else if (!failClosedFirewall) {
        const remainingSafe = dlpStreamer.finalize(scannedTail);
        if (remainingSafe) {
          writeSse(response, 'delta', { text: remainingSafe });
        }
      }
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
    console.error('[ai] streamAgentChat interrupted', {
      boardId,
      userId,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
    });
    if (error instanceof CanaryLeakError) {
      if (!abortController.signal.aborted) writeSse(response, 'error', CANARY_BLOCK_EVENT);
    } else if (!abortController.signal.aborted) {
      writeSse(response, 'error', {
        code: 'AI_STREAM_INTERRUPTED',
        detail: 'AI response stream was interrupted. Please try again.',
      });
    }
  } finally {
    reader.releaseLock();
    if (!response.writableEnded) response.end();
  }
}
