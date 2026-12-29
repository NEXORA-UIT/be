import { SystemRole, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { decryptSecret, encryptSecret } from '../../../shared/utils/crypto.util.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';

export const LLM_PROVIDERS = ['deepseek', 'gemini', 'openai'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

/**
 * STRICT SSRF-safe domain allowlist for live API key verification.
 * No arbitrary URLs or user-supplied base URLs are ever permitted.
 */
export const LLM_PROVIDER_TEST_ENDPOINTS: Record<LlmProvider, string> = {
  deepseek: 'https://api.deepseek.com/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models',
  openai: 'https://api.openai.com/v1/models',
};

const TEST_TIMEOUT_MS = 8_000;

export type MaskedWorkspaceLlmConfig = {
  workspaceId: string;
  provider: LlmProvider;
  fallbackProvider: LlmProvider | null;
  modelName: string | null;
  fallbackModelName: string | null;
  maskedApiKey: string;
  keyLast4: string;
  maskedFallbackApiKey: string | null;
  fallbackKeyLast4: string | null;
  keyVersion: number;
  isEnabled: boolean;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  updatedBy: string;
  updatedAt: string;
};

export type UpsertWorkspaceLlmConfigInput = {
  provider: LlmProvider;
  fallbackProvider?: LlmProvider | null;
  modelName?: string | null;
  fallbackModelName?: string | null;
  apiKey?: string;
  fallbackApiKey?: string | null;
  isEnabled?: boolean;
};

export type LlmKeyTestTarget = 'primary' | 'fallback';

export type LlmKeyTestResult = {
  target: LlmKeyTestTarget;
  provider: LlmProvider;
  endpoint: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string;
  testedAt: string;
};

/**
 * Fallback chain rule:
 * Fallback ONLY on HTTP 429 (rate limit), 5xx (provider outage), or
 * timeout/network error (no HTTP status code).
 * NEVER fallback on 401/403/400/404 or Prompt Firewall blocks.
 */
export function shouldFallbackOnLlmStatus(statusCode?: number | null): boolean {
  if (statusCode === undefined || statusCode === null) {
    return true; // timeout / network error
  }
  return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function maskKeyLast4(keyLast4: string): string {
  return `****${keyLast4}`;
}

function extractLast4(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed.slice(-4);
}

function toMaskedDto(row: {
  workspaceId: string;
  provider: string;
  fallbackProvider: string | null;
  modelName: string | null;
  fallbackModelName: string | null;
  keyLast4: string;
  fallbackKeyLast4?: string | null;
  keyVersion: number;
  isEnabled: boolean;
  lastTestedAt: Date | null;
  lastTestStatus: string | null;
  updatedBy: string;
  updatedAt: Date;
}): MaskedWorkspaceLlmConfig {
  return {
    workspaceId: row.workspaceId,
    provider: row.provider as LlmProvider,
    fallbackProvider: (row.fallbackProvider as LlmProvider | null) ?? null,
    modelName: row.modelName,
    fallbackModelName: row.fallbackModelName,
    maskedApiKey: maskKeyLast4(row.keyLast4),
    keyLast4: row.keyLast4,
    maskedFallbackApiKey: row.fallbackKeyLast4 ? maskKeyLast4(row.fallbackKeyLast4) : null,
    fallbackKeyLast4: row.fallbackKeyLast4 ?? null,
    keyVersion: row.keyVersion,
    isEnabled: row.isEnabled,
    lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
    lastTestStatus: row.lastTestStatus,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function assertWorkspaceOwnerOrSystemAdmin(
  workspaceId: string,
  userId: string,
  systemRole: SystemRole,
): Promise<void> {
  if (systemRole === SystemRole.SYSTEM_ADMIN) {
    return;
  }
  const membership = await prisma.workspaceMembership.findUnique({
    where: {
      workspaceId_userId: { workspaceId, userId },
    },
    select: { role: true, endedAt: true },
  });
  if (!membership || membership.endedAt || membership.role !== WorkspaceRole.OWNER) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only Workspace OWNER or System Administrator can manage BYOK LLM keys',
    );
  }
}

export async function getWorkspaceLlmConfig(
  workspaceId: string,
): Promise<MaskedWorkspaceLlmConfig | null> {
  const row = await prisma.workspaceLlmConfig.findUnique({
    where: { workspaceId },
  });
  return row ? toMaskedDto(row) : null;
}

export async function upsertWorkspaceLlmConfig(
  workspaceId: string,
  actorUserId: string,
  input: UpsertWorkspaceLlmConfigInput,
): Promise<MaskedWorkspaceLlmConfig> {
  const existing = await prisma.workspaceLlmConfig.findUnique({
    where: { workspaceId },
  });

  if (!existing && (!input.apiKey || !input.apiKey.trim())) {
    throw new AppError(400, 'VALIDATION_ERROR', 'API key is required when creating LLM config');
  }

  if (existing) {
    const rotatingKey = Boolean(input.apiKey && input.apiKey.trim());
    const trimmedKey = rotatingKey ? input.apiKey!.trim() : null;
    const nextFallbackProvider = input.fallbackProvider ?? null;
    const fallbackProviderChanged = nextFallbackProvider !== existing.fallbackProvider;
    const trimmedFallbackKey =
      input.fallbackApiKey === null ||
      nextFallbackProvider === null ||
      (fallbackProviderChanged && !input.fallbackApiKey?.trim())
        ? null
        : typeof input.fallbackApiKey === 'string' && input.fallbackApiKey.trim()
          ? input.fallbackApiKey.trim()
          : undefined;
    const rotatedFallbackKey = typeof trimmedFallbackKey === 'string';
    const clearedFallbackKey =
      trimmedFallbackKey === null && Boolean(existing.encryptedFallbackApiKey);
    const shouldBumpVersion = Boolean(trimmedKey) || rotatedFallbackKey || clearedFallbackKey;
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.workspaceLlmConfig.update({
        where: { workspaceId },
        data: {
          provider: input.provider,
          fallbackProvider: nextFallbackProvider,
          modelName: input.modelName?.trim() || null,
          fallbackModelName: nextFallbackProvider ? input.fallbackModelName?.trim() || null : null,
          isEnabled: input.isEnabled ?? existing.isEnabled,
          updatedBy: actorUserId,
          ...(shouldBumpVersion ? { keyVersion: { increment: 1 } } : {}),
          ...(trimmedKey
            ? {
                encryptedApiKey: encryptSecret(trimmedKey),
                keyLast4: extractLast4(trimmedKey),
              }
            : {}),
          ...(trimmedFallbackKey === null
            ? {
                encryptedFallbackApiKey: null,
                fallbackKeyLast4: null,
              }
            : trimmedFallbackKey !== undefined
              ? {
                  encryptedFallbackApiKey: encryptSecret(trimmedFallbackKey),
                  fallbackKeyLast4: extractLast4(trimmedFallbackKey),
                }
              : {}),
        },
      });
      await tx.systemAuditLog.create({
        data: {
          actorUserId,
          action: 'WORKSPACE_LLM_CONFIG_UPDATED',
          targetType: 'WORKSPACE_LLM_CONFIG',
          targetId: workspaceId,
          metadata: {
            provider: row.provider,
            fallbackProvider: row.fallbackProvider,
            keyVersion: row.keyVersion,
            rotatedKey: rotatingKey,
            rotatedFallbackKey,
            clearedFallbackKey,
            isEnabled: row.isEnabled,
          },
        },
      });
      return row;
    });
    return toMaskedDto(updated);
  }

  const trimmedKey = input.apiKey!.trim();
  const hasFallbackProvider = Boolean(input.fallbackProvider);
  const trimmedFallbackKey =
    hasFallbackProvider && typeof input.fallbackApiKey === 'string' && input.fallbackApiKey.trim()
      ? input.fallbackApiKey.trim()
      : null;
  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.workspaceLlmConfig.create({
      data: {
        workspaceId,
        provider: input.provider,
        fallbackProvider: input.fallbackProvider ?? null,
        modelName: input.modelName?.trim() || null,
        fallbackModelName: hasFallbackProvider ? input.fallbackModelName?.trim() || null : null,
        encryptedApiKey: encryptSecret(trimmedKey),
        keyLast4: extractLast4(trimmedKey),
        encryptedFallbackApiKey: trimmedFallbackKey ? encryptSecret(trimmedFallbackKey) : null,
        fallbackKeyLast4: trimmedFallbackKey ? extractLast4(trimmedFallbackKey) : null,
        keyVersion: 1,
        isEnabled: input.isEnabled ?? true,
        updatedBy: actorUserId,
      },
    });
    await tx.systemAuditLog.create({
      data: {
        actorUserId,
        action: 'WORKSPACE_LLM_CONFIG_CREATED',
        targetType: 'WORKSPACE_LLM_CONFIG',
        targetId: workspaceId,
        metadata: {
          provider: row.provider,
          fallbackProvider: row.fallbackProvider,
          keyVersion: row.keyVersion,
          isEnabled: row.isEnabled,
        },
      },
    });
    return row;
  });
  return toMaskedDto(created);
}

export async function deleteWorkspaceLlmConfig(
  workspaceId: string,
  actorUserId?: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const result = await tx.workspaceLlmConfig.deleteMany({
      where: { workspaceId },
    });
    if (actorUserId && result.count > 0) {
      await tx.systemAuditLog.create({
        data: {
          actorUserId,
          action: 'WORKSPACE_LLM_CONFIG_DELETED',
          targetType: 'WORKSPACE_LLM_CONFIG',
          targetId: workspaceId,
        },
      });
    }
  });
}

/**
 * Resolves the active Workspace BYOK config for runtime AI execution.
 * ALWAYS checks the Global AI Kill-Switch FIRST so System Admin can stop all AI traffic.
 */
export async function resolveWorkspaceLlmKeyForRuntime(workspaceId: string): Promise<{
  provider: LlmProvider;
  fallbackProvider: LlmProvider | null;
  modelName: string | null;
  fallbackModelName: string | null;
  apiKey: string;
  fallbackApiKey: string | null;
} | null> {
  // Global AI Kill-Switch ALWAYS overrides Workspace BYOK
  await assertAiEnabled();

  const row = await prisma.workspaceLlmConfig.findUnique({
    where: { workspaceId },
  });
  if (!row || !row.isEnabled) {
    return null;
  }

  return {
    provider: row.provider as LlmProvider,
    fallbackProvider: (row.fallbackProvider as LlmProvider | null) ?? null,
    modelName: row.modelName,
    fallbackModelName: row.fallbackModelName,
    apiKey: decryptSecret(row.encryptedApiKey),
    fallbackApiKey: row.encryptedFallbackApiKey ? decryptSecret(row.encryptedFallbackApiKey) : null,
  };
}

export async function testWorkspaceLlmKey(
  workspaceId: string,
  options: {
    target?: LlmKeyTestTarget;
    provider?: LlmProvider;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<LlmKeyTestResult> {
  // Enforce Global AI Kill-Switch on live BYOK key verification
  await assertAiEnabled();

  const target: LlmKeyTestTarget = options.target ?? 'primary';
  const existing = await prisma.workspaceLlmConfig.findUnique({
    where: { workspaceId },
  });

  const storedProviderForTarget = (
    target === 'fallback' ? existing?.fallbackProvider : existing?.provider
  ) as LlmProvider | undefined;
  const testingStoredKey = !options.apiKey?.trim();

  // Prevent cross-provider key exfiltration: never decrypt a stored key for provider A
  // and send it to provider B's endpoint.
  if (
    testingStoredKey &&
    options.provider &&
    storedProviderForTarget &&
    options.provider !== storedProviderForTarget
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Requested provider "${options.provider}" does not match stored ${target} provider "${storedProviderForTarget}"`,
    );
  }

  const provider = options.provider ?? storedProviderForTarget;
  if (!provider || !(provider in LLM_PROVIDER_TEST_ENDPOINTS)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Unsupported LLM provider');
  }

  const endpoint = LLM_PROVIDER_TEST_ENDPOINTS[provider];
  const storedEncrypted =
    target === 'fallback' ? existing?.encryptedFallbackApiKey : existing?.encryptedApiKey;
  const rawApiKey = options.apiKey?.trim()
    ? options.apiKey.trim()
    : storedEncrypted
      ? decryptSecret(storedEncrypted)
      : null;

  if (!rawApiKey) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      target === 'fallback'
        ? 'No fallback API key provided or stored to test'
        : 'No API key provided or stored to test',
    );
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const testedAt = new Date();
  let ok = false;
  let statusCode: number | null = null;
  let message = 'Unknown error';

  try {
    const url = endpoint;
    const headers: Record<string, string> =
      provider === 'gemini'
        ? { 'x-goog-api-key': rawApiKey }
        : { Authorization: `Bearer ${rawApiKey}` };

    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    statusCode = response.status;
    ok = response.ok;
    message = response.ok
      ? `Key verified (${response.status} OK)`
      : `Provider rejected key (HTTP ${response.status})`;
  } catch (err) {
    ok = false;
    statusCode = null;
    message =
      err instanceof Error && err.name === 'TimeoutError'
        ? `Request timed out after ${TEST_TIMEOUT_MS}ms`
        : 'Network error reaching provider endpoint';
  }

  const latencyMs = Date.now() - startedAt;

  // Only update primary lastTestedAt/lastTestStatus when verifying the stored primary key
  if (existing && target === 'primary' && testingStoredKey) {
    await prisma.workspaceLlmConfig.update({
      where: { workspaceId },
      data: {
        lastTestedAt: testedAt,
        lastTestStatus: ok ? 'OK' : `FAILED:${statusCode ?? 'NETWORK'}`,
      },
    });
  }

  return {
    target,
    provider,
    endpoint,
    ok,
    statusCode,
    latencyMs,
    message,
    testedAt: testedAt.toISOString(),
  };
}
