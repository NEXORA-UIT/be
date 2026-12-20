import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SystemRole, UserStatus, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import {
  recordSecurityIncident,
  sanitizeIncidentSummary,
} from '../../src/modules/system-admin/services/security-incident.service.js';
import {
  getAiUsageSummary,
  listSecurityIncidents,
} from '../../src/modules/system-admin/services/system-admin.service.js';
import {
  assertWorkspaceOwnerOrSystemAdmin,
  deleteWorkspaceLlmConfig,
  getWorkspaceLlmConfig,
  LLM_PROVIDER_TEST_ENDPOINTS,
  resolveWorkspaceLlmKeyForRuntime,
  shouldFallbackOnLlmStatus,
  testWorkspaceLlmKey,
  upsertWorkspaceLlmConfig,
} from '../../src/modules/workspaces/services/workspace-llm.service.js';

describe('Wave 1: SecurityIncident SOC Log + BYOK LLM Vault + AI Usage Tracking', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let adminUserId = '';
  let ownerUserId = '';
  let memberUserId = '';
  let workspaceId = '';

  before(async () => {
    const [admin, owner, member, ws] = await Promise.all([
      prisma.user.create({
        data: {
          email: `wave1-admin-${suffix}@example.test`,
          fullName: 'Wave1 Admin',
          systemRole: SystemRole.SYSTEM_ADMIN,
          status: UserStatus.ACTIVE,
        },
      }),
      prisma.user.create({
        data: {
          email: `wave1-owner-${suffix}@example.test`,
          fullName: 'Wave1 Owner',
          systemRole: SystemRole.USER,
          status: UserStatus.ACTIVE,
        },
      }),
      prisma.user.create({
        data: {
          email: `wave1-member-${suffix}@example.test`,
          fullName: 'Wave1 Member',
          systemRole: SystemRole.USER,
          status: UserStatus.ACTIVE,
        },
      }),
      prisma.workspace.create({
        data: { name: `Wave1 Test WS ${suffix}` },
      }),
    ]);

    adminUserId = admin.id;
    ownerUserId = owner.id;
    memberUserId = member.id;
    workspaceId = ws.id;

    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId, userId: ownerUserId, role: WorkspaceRole.OWNER },
        { workspaceId, userId: memberUserId, role: WorkspaceRole.MEMBER },
      ],
    });
  });

  after(async () => {
    await prisma.securityIncident.deleteMany({ where: { workspaceId } });
    await prisma.aiUsageLog.deleteMany({ where: { workspaceId } });
    await prisma.workspaceLlmConfig.deleteMany({ where: { workspaceId } });
    await prisma.systemSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', isAiDisabled: false },
      update: { isAiDisabled: false },
    });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({
      where: { id: { in: [adminUserId, ownerUserId, memberUserId] } },
    });
  });

  it('sanitizes secrets in SecurityIncident summaries and lists incidents with user info', async () => {
    const rawSecret = 'sk-supersecretkey1234567890abcdef';
    const sanitized = sanitizeIncidentSummary(`Leak attempt with ${rawSecret}`);
    assert.ok(!sanitized.includes(rawSecret));
    assert.ok(sanitized.includes('[REDACTED_SECRET]'));

    await recordSecurityIncident({
      userId: ownerUserId,
      workspaceId,
      incidentType: 'PROMPT_INJECTION',
      severity: 'HIGH',
      actionTaken: 'BLOCKED',
      summary: `Blocked injection containing ${rawSecret}`,
    });

    const list = await listSecurityIncidents({
      page: 1,
      limit: 20,
      incidentType: 'PROMPT_INJECTION',
      severity: 'HIGH',
    });
    const found = list.items.find((i) => i.workspaceId === workspaceId);
    assert.ok(found, 'Expected recorded SecurityIncident to be returned');
    assert.ok(!found.summary.includes(rawSecret));
    assert.equal(found.user?.id, ownerUserId);
  });

  it('enforces RBAC, encrypts/masks/rotates/deletes BYOK LLM config', async () => {
    // Member denied
    await assert.rejects(
      () => assertWorkspaceOwnerOrSystemAdmin(workspaceId, memberUserId, SystemRole.USER),
      /Only Workspace OWNER or System Administrator/,
    );
    // Owner & System Admin allowed
    await assertWorkspaceOwnerOrSystemAdmin(workspaceId, ownerUserId, SystemRole.USER);
    await assertWorkspaceOwnerOrSystemAdmin(workspaceId, adminUserId, SystemRole.SYSTEM_ADMIN);

    const firstKey = 'sk-test-initial-key-1111';
    const created = await upsertWorkspaceLlmConfig(workspaceId, ownerUserId, {
      provider: 'deepseek',
      fallbackProvider: 'openai',
      apiKey: firstKey,
    });
    assert.equal(created.maskedApiKey, '****1111');
    assert.equal(created.keyVersion, 1);
    assert.ok(!JSON.stringify(created).includes(firstKey));

    // Rotate key bumps keyVersion
    const secondKey = 'sk-test-rotated-key-9999';
    const rotated = await upsertWorkspaceLlmConfig(workspaceId, ownerUserId, {
      provider: 'deepseek',
      fallbackProvider: 'gemini',
      apiKey: secondKey,
    });
    assert.equal(rotated.maskedApiKey, '****9999');
    assert.equal(rotated.keyVersion, 2);

    const fetched = await getWorkspaceLlmConfig(workspaceId);
    assert.equal(fetched?.maskedApiKey, '****9999');

    // SSRF allowlist test with stubbed fetch
    let capturedUrl = '';
    const testResult = await testWorkspaceLlmKey(workspaceId, {
      provider: 'deepseek',
      fetchImpl: (async (url: string | URL | Request) => {
        capturedUrl = String(url);
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(capturedUrl, LLM_PROVIDER_TEST_ENDPOINTS.deepseek);
    assert.equal(testResult.ok, true);

    await deleteWorkspaceLlmConfig(workspaceId);
    const afterDelete = await getWorkspaceLlmConfig(workspaceId);
    assert.equal(afterDelete, null);
  });

  it('enforces fallback status rules (429/5xx/network only, NOT 401/403/400)', () => {
    assert.equal(shouldFallbackOnLlmStatus(429), true);
    assert.equal(shouldFallbackOnLlmStatus(500), true);
    assert.equal(shouldFallbackOnLlmStatus(503), true);
    assert.equal(shouldFallbackOnLlmStatus(null), true);
    assert.equal(shouldFallbackOnLlmStatus(undefined), true);
    assert.equal(shouldFallbackOnLlmStatus(401), false);
    assert.equal(shouldFallbackOnLlmStatus(403), false);
    assert.equal(shouldFallbackOnLlmStatus(400), false);
  });

  it('Global AI Kill-Switch always overrides Workspace BYOK resolution', async () => {
    await upsertWorkspaceLlmConfig(workspaceId, ownerUserId, {
      provider: 'openai',
      apiKey: 'sk-byok-override-test-4321',
    });

    await prisma.systemSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', isAiDisabled: true },
      update: { isAiDisabled: true },
    });

    await assert.rejects(
      () => resolveWorkspaceLlmKeyForRuntime(workspaceId),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code: string }).code === 'AI_SERVICE_DISABLED',
    );
  });

  it('aggregates AiUsageLog into 24h and 7d summaries', async () => {
    await prisma.aiUsageLog.create({
      data: {
        workspaceId,
        userId: ownerUserId,
        provider: 'deepseek',
        model: 'deepseek-chat',
        promptTokens: 100,
        completionTokens: 200,
        estimatedCostUsd: 0.0005,
      },
    });

    const summary = await getAiUsageSummary();
    assert.ok(summary.last24h.requestCount >= 1);
    assert.ok(summary.last24h.totalPromptTokens >= 100);
    assert.ok(summary.last7d.totalCompletionTokens >= 200);
    assert.ok(summary.last24h.byProvider.some((p) => p.provider === 'deepseek'));
  });
});
