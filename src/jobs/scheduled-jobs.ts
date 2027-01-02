import { DOCUMENT_PROCESSING_TTL_MS } from '../modules/knowledge-base/services/knowledge-base.service.js';
import {
  sweepStaleAsyncJobs,
  sweepStaleWikiIndexing,
} from '../modules/wiki/services/wiki-async.service.js';
import { AiProposalStatus, DocumentStatus } from '@prisma/client';
import { prisma } from '../infrastructure/database/prisma.js';
import { retryPendingObjectCleanups } from '../modules/collaboration/services/collaboration.service.js';
import { createDueSoonReminders } from '../modules/notifications/services/due-reminder.service.js';

const DEFAULT_LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS ?? 90);
const DEFAULT_AUDIT_LOG_RETENTION_DAYS = Number(process.env.AUDIT_LOG_RETENTION_DAYS ?? 180);
const CRON_BATCH_SIZE = 1_000;

async function deleteInBatches(
  findIds: (take: number) => Promise<Array<{ id: string }>>,
  deleteByIds: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let totalDeleted = 0;
  while (true) {
    const batch = await findIds(CRON_BATCH_SIZE);
    if (batch.length === 0) break;
    const res = await deleteByIds(batch.map((r) => r.id));
    totalDeleted += res.count;
    if (batch.length < CRON_BATCH_SIZE) break;
  }
  return totalDeleted;
}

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
  const deletedCount = await deleteInBatches(
    (take) =>
      prisma.refreshToken.findMany({
        where: { OR: [{ expiresAt: { lte: now } }, { revokedAt: { lte: revokedCutoff } }] },
        select: { id: true },
        take,
      }),
    (ids) => prisma.refreshToken.deleteMany({ where: { id: { in: ids } } }),
  );
  return { deletedCount };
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
  const [aiUsageLogsDeleted, syntheticIncidentsDeleted, systemAuditLogsDeleted] = await Promise.all(
    [
      deleteInBatches(
        (take) =>
          prisma.aiUsageLog.findMany({
            where: { createdAt: { lt: cutoff } },
            select: { id: true },
            take,
          }),
        (ids) => prisma.aiUsageLog.deleteMany({ where: { id: { in: ids } } }),
      ),
      deleteInBatches(
        (take) =>
          prisma.securityIncident.findMany({
            where: { createdAt: { lt: cutoff }, isSynthetic: true },
            select: { id: true },
            take,
          }),
        (ids) => prisma.securityIncident.deleteMany({ where: { id: { in: ids } } }),
      ),
      deleteInBatches(
        (take) =>
          prisma.systemAuditLog.findMany({
            where: {
              createdAt: { lt: auditCutoff },
              // Preserve compliance-critical panic-revoke audit records
              NOT: { action: 'PANIC_REVOKE_ALL_TOKENS' },
            },
            select: { id: true },
            take,
          }),
        (ids) => prisma.systemAuditLog.deleteMany({ where: { id: { in: ids } } }),
      ),
    ],
  );
  return {
    retentionDays: days,
    auditLogRetentionDays: auditDays,
    aiUsageLogsDeleted,
    syntheticIncidentsDeleted,
    systemAuditLogsDeleted,
  };
}

export async function sweepStaleProcessingDocuments(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - DOCUMENT_PROCESSING_TTL_MS);
  const swept = await prisma.knowledgeDocument.updateMany({
    where: {
      status: DocumentStatus.PROCESSING,
      deletedAt: null,
      updatedAt: { lt: staleCutoff },
    },
    data: {
      status: DocumentStatus.FAILED,
      processingToken: null,
      metadata: { errorMessage: 'Document processing timed out after 10 minutes' },
    },
  });
  return { sweptCount: swept.count };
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
    results.staleDocumentsSweep = await sweepStaleProcessingDocuments();
  } catch (error) {
    console.error('Stale document sweep could not run:', error);
    results.staleDocumentsSweep = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.staleWikiIndexingSweep = await sweepStaleWikiIndexing();
  } catch (error) {
    console.error('Stale wiki indexing sweep could not run:', error);
    results.staleWikiIndexingSweep = { error: 'EXECUTION_FAILED' };
    failed = true;
  }

  try {
    results.staleAsyncJobsSweep = await sweepStaleAsyncJobs();
  } catch (error) {
    console.error('Stale async jobs sweep could not run:', error);
    results.staleAsyncJobsSweep = { error: 'EXECUTION_FAILED' };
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
