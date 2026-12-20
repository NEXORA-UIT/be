import { SystemRole, UserStatus } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import {
  disconnectRealtimeUser,
  disconnectRealtimeWorkspace,
} from '../../../infrastructure/realtime/events.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { logoutAll } from '../../auth/services/token.service.js';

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

export { SystemRole };
