import { SystemRole, UserStatus } from '@prisma/client';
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
  const setting = await prisma.systemSetting.upsert({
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

  const updated = await prisma.user.update({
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

export async function updateWorkspaceFreeze(workspaceId: string, isFrozen: boolean) {
  const existing = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true },
  });
  if (!existing) throw accessErrors.notFound('Workspace');

  const updated = await prisma.workspace.update({
    where: { id: workspaceId },
    data: { isFrozen },
    select: { id: true, name: true, isFrozen: true, archivedAt: true, updatedAt: true },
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
          blockedInjections: typeof raw.blocked_injections === 'number' ? raw.blocked_injections : 0,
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

  return {
    revokedGithubTokens: githubCount,
    revokedOAuthTokens: oauthCount,
    revokedSessions,
    revokedAt: now.toISOString(),
  };
}

export { SystemRole };
