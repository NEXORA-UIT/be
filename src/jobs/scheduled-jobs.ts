import { AiProposalStatus } from '@prisma/client';
import { prisma } from '../infrastructure/database/prisma.js';
import { retryPendingObjectCleanups } from '../modules/collaboration/services/collaboration.service.js';
import { createDueSoonReminders } from '../modules/notifications/services/due-reminder.service.js';

const DEFAULT_LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS ?? 90);
const DEFAULT_AUDIT_LOG_RETENTION_DAYS = Number(process.env.AUDIT_LOG_RETENTION_DAYS ?? 180);

export async function expireStaleAiProposals() {
  const now = new Date();
  const expired = await prisma.aiProposal.updateMany({
    where: {
      status: AiProposalStatus.PENDING,
      expiresAt: { lte: now },
    },
    data: {
      status: AiProposalStatus.EXPIRED,
    },
  });
  return { expiredCount: expired.count };
}

export async function cleanupExpiredRefreshTokens() {
  const now = new Date();
  const revokedCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const deleted = await prisma.refreshToken.deleteMany({
    where: {
      OR: [{ expiresAt: { lte: now } }, { revokedAt: { lte: revokedCutoff } }],
    },
  });
  return { deletedCount: deleted.count };
}

export async function pruneRetentionLogs(
  retentionDays = DEFAULT_LOG_RETENTION_DAYS,
  auditLogRetentionDays = DEFAULT_AUDIT_LOG_RETENTION_DAYS,
) {
  const days = Number.isFinite(retentionDays) && retentionDays >= 7 ? retentionDays : 90;
  const auditDays =
    Number.isFinite(auditLogRetentionDays) && auditLogRetentionDays >= 7
      ? auditLogRetentionDays
      : 180;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const auditCutoff = new Date(Date.now() - auditDays * 24 * 60 * 60 * 1000);
  const [usageDeleted, incidentDeleted, auditDeleted] = await Promise.all([
    prisma.aiUsageLog.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.securityIncident.deleteMany({
      where: { createdAt: { lt: cutoff }, isSynthetic: true },
    }),
    prisma.systemAuditLog.deleteMany({ where: { createdAt: { lt: auditCutoff } } }),
  ]);
  return {
    retentionDays: days,
    auditLogRetentionDays: auditDays,
    aiUsageLogsDeleted: usageDeleted.count,
    syntheticIncidentsDeleted: incidentDeleted.count,
    systemAuditLogsDeleted: auditDeleted.count,
  };
}

export async function runScheduledJobs() {
  const results: Record<string, unknown> = {};
  let failed = false;

  try {
    results.attachmentCleanup = await retryPendingObjectCleanups();
  } catch (error) {
    console.error('Attachment cleanup could not run:', error);
    results.attachmentCleanup = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.dueReminders = await createDueSoonReminders();
  } catch (error) {
    console.error('Due reminders could not run:', error);
    results.dueReminders = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.aiProposalExpiry = await expireStaleAiProposals();
  } catch (error) {
    console.error('AI proposal expiry sweep could not run:', error);
    results.aiProposalExpiry = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.refreshTokenCleanup = await cleanupExpiredRefreshTokens();
  } catch (error) {
    console.error('Refresh token cleanup could not run:', error);
    results.refreshTokenCleanup = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.logRetention = await pruneRetentionLogs();
  } catch (error) {
    console.error('Log retention prune could not run:', error);
    results.logRetention = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  return { completedAt: new Date().toISOString(), ...results, failed };
}
