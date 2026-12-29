import { type Prisma, SystemRole, UserStatus } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  disconnectRealtimeUser,
  disconnectRealtimeWorkspace,
} from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { logoutAll } from '../../auth/services/token.service.js';
import { buildFirewallHeaders } from '../../ai/utils/prompt-firewall.util.js';
import { getVaultHealth } from './credential-broker.service.js';
import { BYPASSABLE_INCIDENT_TYPES, recordSecurityIncident } from './security-incident.service.js';

export async function getAiKillSwitch() {
  const setting = await prisma.systemSetting.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default', isAiDisabled: false },
  });
  return {
    isAiDisabled: setting.isAiDisabled,
    maintenanceMessage: setting.maintenanceMessage,
    updatedBy: setting.updatedBy,
    updatedAt: setting.updatedAt.toISOString(),
  };
}

export async function setAiKillSwitch(
  adminUserId: string,
  input: { isAiDisabled: boolean; maintenanceMessage?: string | null },
) {
  const setting = await prisma.$transaction(async (tx) => {
    const updated = await tx.systemSetting.upsert({
      where: { id: 'default' },
      update: {
        isAiDisabled: input.isAiDisabled,
        ...(input.maintenanceMessage !== undefined
          ? { maintenanceMessage: input.maintenanceMessage }
          : {}),
        updatedBy: adminUserId,
      },
      create: {
        id: 'default',
        isAiDisabled: input.isAiDisabled,
        maintenanceMessage: input.maintenanceMessage ?? null,
        updatedBy: adminUserId,
      },
    });
    await tx.systemAuditLog.create({
      data: {
        actorUserId: adminUserId,
        action: input.isAiDisabled ? 'AI_KILL_SWITCH_ENABLED' : 'AI_KILL_SWITCH_DISABLED',
        targetType: 'SYSTEM_SETTING',
        targetId: 'default',
        metadata: {
          isAiDisabled: updated.isAiDisabled,
          maintenanceMessage: updated.maintenanceMessage,
        },
      },
    });
    return updated;
  });
  return {
    isAiDisabled: setting.isAiDisabled,
    maintenanceMessage: setting.maintenanceMessage,
    updatedBy: setting.updatedBy,
    updatedAt: setting.updatedAt.toISOString(),
  };
}

export async function listAdminUsers(params: {
  q?: string;
  status?: UserStatus;
  page: number;
  limit: number;
}) {
  const where: Record<string, unknown> = {};
  if (params.status) where.status = params.status;
  if (params.q?.trim()) {
    const query = params.q.trim();
    where.OR = [
      { email: { contains: query, mode: 'insensitive' } },
      { fullName: { contains: query, mode: 'insensitive' } },
    ];
  }

  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (params.page - 1) * params.limit,
      take: params.limit,
      select: {
        id: true,
        email: true,
        fullName: true,
        avatarUrl: true,
        systemRole: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
  ]);

  return {
    items: users.map((u) => ({
      ...u,
      createdAt: u.createdAt.toISOString(),
      updatedAt: u.updatedAt.toISOString(),
    })),
    total,
    page: params.page,
    limit: params.limit,
  };
}

export async function updateAdminUserStatus(
  adminUserId: string,
  targetUserId: string,
  status: UserStatus,
) {
  if (adminUserId === targetUserId && status === UserStatus.LOCKED) {
    throw new AppError(400, 'VALIDATION_ERROR', 'System Admin cannot lock their own account');
  }
  const existing = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: { id: true, systemRole: true },
  });
  if (!existing) throw accessErrors.notFound('User');

  const updated = await prisma.$transaction(async (tx) => {
    const user = await tx.user.update({
      where: { id: targetUserId },
      data: { status },
      select: {
        id: true,
        email: true,
        fullName: true,
        avatarUrl: true,
        systemRole: true,
        status: true,
        updatedAt: true,
      },
    });
    await tx.systemAuditLog.create({
      data: {
        actorUserId: adminUserId,
        action: status === UserStatus.LOCKED ? 'USER_LOCKED' : 'USER_UNLOCKED',
        targetType: 'USER',
        targetId: targetUserId,
        metadata: { status },
      },
    });
    return user;
  });

  if (status === UserStatus.LOCKED) {
    await logoutAll(targetUserId).catch(() => undefined);
    await disconnectRealtimeUser(targetUserId).catch(() => undefined);
  }

  return {
    ...updated,
    updatedAt: updated.updatedAt.toISOString(),
  };
}

export async function listAdminWorkspaces(params: {
  q?: string;
  status?: 'ACTIVE' | 'FROZEN' | 'ARCHIVED';
  page: number;
  limit: number;
}) {
  const where: Record<string, unknown> = {};
  if (params.q?.trim()) {
    where.name = { contains: params.q.trim(), mode: 'insensitive' };
  }
  if (params.status === 'FROZEN') {
    where.isFrozen = true;
    where.archivedAt = null;
  } else if (params.status === 'ARCHIVED') {
    where.archivedAt = { not: null };
  } else if (params.status === 'ACTIVE') {
    where.isFrozen = false;
    where.archivedAt = null;
  }

  const [total, workspaces] = await Promise.all([
    prisma.workspace.count({ where }),
    prisma.workspace.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (params.page - 1) * params.limit,
      take: params.limit,
      include: {
        _count: {
          select: {
            memberships: { where: { endedAt: null } },
            boards: true,
          },
        },
      },
    }),
  ]);

  return {
    items: workspaces.map((ws) => ({
      id: ws.id,
      name: ws.name,
      description: ws.description,
      domainCategory: ws.domainCategory,
      isFrozen: ws.isFrozen,
      archivedAt: ws.archivedAt ? ws.archivedAt.toISOString() : null,
      memberCount: ws._count.memberships,
      boardCount: ws._count.boards,
      createdAt: ws.createdAt.toISOString(),
      updatedAt: ws.updatedAt.toISOString(),
    })),
    total,
    page: params.page,
    limit: params.limit,
  };
}

export async function updateWorkspaceFreeze(
  workspaceId: string,
  isFrozen: boolean,
  adminUserId?: string,
) {
  const existing = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true },
  });
  if (!existing) throw accessErrors.notFound('Workspace');

  const updated = await prisma.$transaction(async (tx) => {
    const workspace = await tx.workspace.update({
      where: { id: workspaceId },
      data: { isFrozen },
      select: { id: true, name: true, isFrozen: true, archivedAt: true, updatedAt: true },
    });
    if (adminUserId) {
      await tx.systemAuditLog.create({
        data: {
          actorUserId: adminUserId,
          action: isFrozen ? 'WORKSPACE_FROZEN' : 'WORKSPACE_UNFROZEN',
          targetType: 'WORKSPACE',
          targetId: workspaceId,
          metadata: { isFrozen, workspaceName: workspace.name },
        },
      });
    }
    return workspace;
  });

  if (isFrozen) {
    await disconnectRealtimeWorkspace(workspaceId).catch(() => undefined);
  }

  return {
    id: updated.id,
    name: updated.name,
    isFrozen: updated.isFrozen,
    archivedAt: updated.archivedAt ? updated.archivedAt.toISOString() : null,
    updatedAt: updated.updatedAt.toISOString(),
  };
}

type RawFirewallMetrics = {
  total_input_scans?: number;
  total_output_scans?: number;
  blocked_injections?: number;
  redacted_secrets?: number;
  canary_alerts?: number;
};

export async function getSecurityOverview(fetchImpl: typeof fetch = fetch) {
  const firewallUrl = process.env.PROMPT_FIREWALL_URL?.trim();
  const litellmConfigured = Boolean(process.env.LITELLM_BASE_URL?.trim());
  const promptFirewallConfigured = Boolean(firewallUrl);

  const [vault, activeGithubConnections, activeOAuthAccounts] = await Promise.all([
    getVaultHealth(fetchImpl),
    prisma.gitHubConnection.count({ where: { accessTokenEncrypted: { not: null } } }),
    prisma.oAuthAccount.count({ where: { accessTokenEncrypted: { not: null } } }),
  ]);

  let firewallReachable = false;
  let firewallMetrics: {
    totalScans: number;
    blockedInjections: number;
    redactedSecrets: number;
    canaryAlerts: number;
  } | null = null;

  if (firewallUrl) {
    const normalizedUrl = firewallUrl.replace(/\/+$/, '');
    try {
      const response = await fetchImpl(`${normalizedUrl}/v1/metrics`, {
        method: 'GET',
        headers: buildFirewallHeaders(),
        signal: AbortSignal.timeout(3_000),
      });
      if (response.ok) {
        firewallReachable = true;
        const raw = (await response.json()) as RawFirewallMetrics;
        const totalInput = typeof raw.total_input_scans === 'number' ? raw.total_input_scans : 0;
        const totalOutput = typeof raw.total_output_scans === 'number' ? raw.total_output_scans : 0;
        firewallMetrics = {
          totalScans: totalInput + totalOutput,
          blockedInjections:
            typeof raw.blocked_injections === 'number' ? raw.blocked_injections : 0,
          redactedSecrets: typeof raw.redacted_secrets === 'number' ? raw.redacted_secrets : 0,
          canaryAlerts: typeof raw.canary_alerts === 'number' ? raw.canary_alerts : 0,
        };
      }
    } catch {
      firewallReachable = false;
    }
  }

  return {
    firewall: {
      configured: promptFirewallConfigured,
      reachable: firewallReachable,
      metrics: firewallMetrics,
    },
    vault,
    gateway: {
      litellmConfigured,
      promptFirewallConfigured,
    },
    tokens: {
      activeGithubConnections,
      activeOAuthAccounts,
    },
  };
}

export async function panicRevokeAllTokens(
  actorUserId: string,
  options: { revokeSessions?: boolean } = {},
) {
  const revokeSessions = options.revokeSessions ?? true;
  const now = new Date();
  const { githubCount, oauthCount, revokedSessions, affectedUserIds } = await prisma.$transaction(
    async (tx) => {
      const githubResult = await tx.gitHubConnection.updateMany({
        where: {
          OR: [
            { accessTokenEncrypted: { not: null } },
            { webhookSecret: { not: null } },
            { webhookStatus: { not: 'REVOKED' } },
          ],
        },
        data: {
          accessTokenEncrypted: null,
          webhookSecret: null,
          webhookStatus: 'REVOKED',
        },
      });
      const oauthResult = await tx.oAuthAccount.updateMany({
        where: { accessTokenEncrypted: { not: null } },
        data: { accessTokenEncrypted: null },
      });
      let sessionCount = 0;
      let userIds: string[] = [];
      if (revokeSessions) {
        const activeTokens = await tx.refreshToken.findMany({
          where: { revokedAt: null },
          select: { userId: true },
          distinct: ['userId'],
        });
        userIds = activeTokens.map((t) => t.userId);
        const sessionResult = await tx.refreshToken.updateMany({
          where: { revokedAt: null },
          data: { revokedAt: now },
        });
        sessionCount = sessionResult.count;
      }
      return {
        githubCount: githubResult.count,
        oauthCount: oauthResult.count,
        revokedSessions: sessionCount,
        affectedUserIds: userIds,
      };
    },
  );

  if (revokeSessions && affectedUserIds.length > 0) {
    await Promise.allSettled(affectedUserIds.map((uid) => disconnectRealtimeUser(uid)));
  }

  console.warn('[security] panic-revoke executed', {
    actorUserId,
    revokedGithubTokens: githubCount,
    revokedOAuthTokens: oauthCount,
    revokedSessions,
    revokedAt: now.toISOString(),
  });

  await recordSecurityIncident({
    userId: actorUserId,
    incidentType: 'PANIC_REVOKE',
    severity: 'CRITICAL',
    actionTaken: 'REVOKED',
    summary: `Panic revoke executed: ${githubCount} GitHub tokens, ${oauthCount} OAuth tokens, ${revokedSessions} sessions revoked`,
  });

  await prisma.systemAuditLog
    .create({
      data: {
        actorUserId,
        action: 'PANIC_REVOKE_ALL_TOKENS',
        targetType: 'SYSTEM',
        targetId: 'global',
        metadata: {
          revokedGithubTokens: githubCount,
          revokedOAuthTokens: oauthCount,
          revokedSessions,
        },
      },
    })
    .catch(() => undefined);

  return {
    revokedGithubTokens: githubCount,
    revokedOAuthTokens: oauthCount,
    revokedSessions,
    revokedAt: now.toISOString(),
  };
}

export async function listSecurityIncidents(params: {
  page: number;
  limit: number;
  incidentType?: string;
  severity?: string;
  includeSynthetic?: boolean;
}) {
  const where: Prisma.SecurityIncidentWhereInput = {};
  if (params.incidentType) {
    where.incidentType = params.incidentType;
  }
  if (params.severity) {
    where.severity = params.severity;
  }
  if (!params.includeSynthetic) {
    where.isSynthetic = false;
  }

  const [total, rows] = await Promise.all([
    prisma.securityIncident.count({ where }),
    prisma.securityIncident.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
  ]);

  const userIds = Array.from(
    new Set(rows.map((r) => r.userId).filter((id): id is string => Boolean(id))),
  );
  const users =
    userIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, email: true, fullName: true, status: true },
        })
      : [];
  const userMap = new Map(users.map((u) => [u.id, u]));

  return {
    items: rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      user: row.userId ? (userMap.get(row.userId) ?? null) : null,
      workspaceId: row.workspaceId,
      boardId: row.boardId,
      incidentType: row.incidentType,
      severity: row.severity,
      actionTaken: row.actionTaken,
      summary: row.summary,
      promptHash: row.promptHash,
      bypassApprovedAt: row.bypassApprovedAt ? row.bypassApprovedAt.toISOString() : null,
      bypassExpiresAt: row.bypassExpiresAt ? row.bypassExpiresAt.toISOString() : null,
      bypassApprovedBy: row.bypassApprovedBy,
      isSynthetic: row.isSynthetic,
      createdAt: row.createdAt.toISOString(),
    })),
    total,
    page: params.page,
    limit: params.limit,
  };
}

type AiUsageWindowSummary = {
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalEstimatedCostUsd: number;
  requestCount: number;
  estimatedRequestCount: number;
  byProvider: Array<{
    provider: string;
    promptTokens: number;
    completionTokens: number;
    estimatedCostUsd: number;
    requestCount: number;
  }>;
};

async function aggregateAiUsageSince(since: Date): Promise<AiUsageWindowSummary> {
  const [rows, estimatedRequestCount] = await Promise.all([
    prisma.aiUsageLog.groupBy({
      by: ['provider'],
      where: { createdAt: { gte: since } },
      _sum: {
        promptTokens: true,
        completionTokens: true,
        estimatedCostUsd: true,
      },
      _count: { _all: true },
    }),
    prisma.aiUsageLog.count({
      where: { createdAt: { gte: since }, isEstimated: true },
    }),
  ]);

  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalEstimatedCostUsd = 0;
  let requestCount = 0;

  const byProvider = rows.map((r) => {
    const promptTokens = r._sum.promptTokens ?? 0;
    const completionTokens = r._sum.completionTokens ?? 0;
    const estimatedCostUsd = Number((r._sum.estimatedCostUsd ?? 0).toFixed(6));
    const count = r._count._all;
    totalPromptTokens += promptTokens;
    totalCompletionTokens += completionTokens;
    totalEstimatedCostUsd += estimatedCostUsd;
    requestCount += count;
    return {
      provider: r.provider,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
      requestCount: count,
    };
  });

  return {
    totalPromptTokens,
    totalCompletionTokens,
    totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
    requestCount,
    estimatedRequestCount,
    byProvider,
  };
}

export async function getAiUsageSummary() {
  const now = Date.now();
  const since24h = new Date(now - 24 * 60 * 60 * 1000);
  const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000);

  const [last24h, last7d] = await Promise.all([
    aggregateAiUsageSince(since24h),
    aggregateAiUsageSince(since7d),
  ]);

  return { last24h, last7d };
}

export async function approveSecurityIncidentBypass(
  adminUserId: string,
  incidentId: string,
  input: { ttlMinutes?: number; note?: string },
) {
  const existing = await prisma.securityIncident.findUnique({
    where: { id: incidentId },
    select: { id: true, userId: true, promptHash: true, incidentType: true, actionTaken: true },
  });
  if (!existing) throw accessErrors.notFound('SecurityIncident');

  if (!BYPASSABLE_INCIDENT_TYPES.has(existing.incidentType)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Bypass approval is not allowed for incident type ${existing.incidentType}`,
    );
  }

  if (!existing.promptHash) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Bypass approval requires an incident with a promptHash',
    );
  }

  const ttlMinutes = input.ttlMinutes ?? 15;
  const now = new Date();
  const bypassExpiresAt = new Date(now.getTime() + ttlMinutes * 60_000);

  const updated = await prisma.$transaction(async (tx) => {
    const incident = await tx.securityIncident.update({
      where: { id: incidentId },
      data: {
        bypassApprovedAt: now,
        bypassExpiresAt,
        bypassApprovedBy: adminUserId,
        actionTaken: 'BYPASS_APPROVED',
      },
    });
    await tx.systemAuditLog.create({
      data: {
        actorUserId: adminUserId,
        action: 'SECURITY_INCIDENT_BYPASS_APPROVED',
        targetType: 'SECURITY_INCIDENT',
        targetId: incidentId,
        metadata: {
          userId: existing.userId,
          ttlMinutes,
          ...(input.note ? { note: input.note } : {}),
        },
      },
    });
    return incident;
  });

  return {
    id: updated.id,
    userId: updated.userId,
    workspaceId: updated.workspaceId,
    boardId: updated.boardId,
    incidentType: updated.incidentType,
    severity: updated.severity,
    actionTaken: updated.actionTaken,
    summary: updated.summary,
    promptHash: updated.promptHash,
    bypassApprovedAt: updated.bypassApprovedAt ? updated.bypassApprovedAt.toISOString() : null,
    bypassExpiresAt: updated.bypassExpiresAt ? updated.bypassExpiresAt.toISOString() : null,
    bypassApprovedBy: updated.bypassApprovedBy,
    isSynthetic: updated.isSynthetic,
    createdAt: updated.createdAt.toISOString(),
  };
}

export async function revokeSecurityIncidentBypass(adminUserId: string, incidentId: string) {
  const existing = await prisma.securityIncident.findUnique({
    where: { id: incidentId },
    select: { id: true, userId: true, actionTaken: true },
  });
  if (!existing) throw accessErrors.notFound('SecurityIncident');

  const restoredAction =
    existing.actionTaken === 'BYPASS_APPROVED' ? 'BLOCKED' : existing.actionTaken;
  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const incident = await tx.securityIncident.update({
      where: { id: incidentId },
      data: {
        bypassExpiresAt: now,
        actionTaken: restoredAction,
      },
    });
    await tx.systemAuditLog.create({
      data: {
        actorUserId: adminUserId,
        action: 'SECURITY_INCIDENT_BYPASS_REVOKED',
        targetType: 'SECURITY_INCIDENT',
        targetId: incidentId,
        metadata: {
          userId: existing.userId,
        },
      },
    });
    return incident;
  });

  return {
    id: updated.id,
    userId: updated.userId,
    workspaceId: updated.workspaceId,
    boardId: updated.boardId,
    incidentType: updated.incidentType,
    severity: updated.severity,
    actionTaken: updated.actionTaken,
    summary: updated.summary,
    promptHash: updated.promptHash,
    bypassApprovedAt: updated.bypassApprovedAt ? updated.bypassApprovedAt.toISOString() : null,
    bypassExpiresAt: updated.bypassExpiresAt ? updated.bypassExpiresAt.toISOString() : null,
    bypassApprovedBy: updated.bypassApprovedBy,
    isSynthetic: updated.isSynthetic,
    createdAt: updated.createdAt.toISOString(),
  };
}

export async function listSystemAuditLogs(params: {
  page: number;
  limit: number;
  action?: string;
  actorId?: string;
  q?: string;
}) {
  const where: Prisma.SystemAuditLogWhereInput = {};
  if (params.action?.trim()) {
    where.action = { contains: params.action.trim(), mode: 'insensitive' };
  }
  if (params.actorId) {
    where.actorUserId = params.actorId;
  }
  if (params.q?.trim()) {
    const query = params.q.trim();
    const matchingUsers = await prisma.user.findMany({
      where: {
        OR: [
          { email: { contains: query, mode: 'insensitive' } },
          { fullName: { contains: query, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
      take: 1000,
    });
    const matchingUserIds = matchingUsers.map((u) => u.id);
    where.OR = [
      { action: { contains: query, mode: 'insensitive' } },
      { targetType: { contains: query, mode: 'insensitive' } },
      { targetId: { contains: query, mode: 'insensitive' } },
      ...(matchingUserIds.length > 0 ? [{ actorUserId: { in: matchingUserIds } }] : []),
    ];
  }

  const [total, rows] = await Promise.all([
    prisma.systemAuditLog.count({ where }),
    prisma.systemAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
  ]);

  const actorIds = Array.from(new Set(rows.map((r) => r.actorUserId)));
  const actors =
    actorIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, email: true, fullName: true },
        })
      : [];
  const actorMap = new Map(actors.map((a) => [a.id, a]));

  return {
    items: rows.map((row) => ({
      id: row.id,
      actorId: row.actorUserId,
      actor: actorMap.get(row.actorUserId) ?? null,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      details: row.metadata ?? null,
      metadata: row.metadata ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
    total,
    page: params.page,
    limit: params.limit,
  };
}

export { SystemRole };
