import { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import { redisConfig } from '../../config/redis/redis.config.js';
import type { EmailMessage } from '../email/email.client.js';

const redisUrl = new URL(redisConfig.url);
const database = Number(redisUrl.pathname.slice(1) || 0);

export const bullConnection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port || (redisUrl.protocol === 'rediss:' ? 6380 : 6379)),
  ...(redisUrl.username ? { username: decodeURIComponent(redisUrl.username) } : {}),
  ...(redisUrl.password ? { password: decodeURIComponent(redisUrl.password) } : {}),
  ...(Number.isInteger(database) && database > 0 ? { db: database } : {}),
  ...(redisUrl.protocol === 'rediss:' ? { tls: {} } : {}),
  maxRetriesPerRequest: null,
};

const defaultJobOptions = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 1_000 },
  removeOnComplete: { age: 24 * 60 * 60, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 5_000 },
};

const wikiJobOptions = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 1_000 },
  removeOnComplete: { age: 24 * 60 * 60, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 5_000 },
};

export const EMAIL_QUEUE_NAME = 'nexora-email';
export const MAINTENANCE_QUEUE_NAME = 'nexora-maintenance';
export const WIKI_REINDEX_QUEUE_NAME = 'wiki-reindex';
export const WIKI_CONVERT_QUEUE_NAME = 'wiki-convert';
export const WIKI_STALE_CHECK_QUEUE_NAME = 'wiki-stale-check';
export const AI_BACKGROUND_JOBS_QUEUE_NAME = 'ai-background-jobs';

export const WIKI_REINDEX_DEBOUNCE_MS = 5_000;

let emailQueue: Queue | undefined;
let maintenanceQueue: Queue | undefined;
let wikiReindexQueue: Queue | undefined;
let wikiConvertQueue: Queue | undefined;
let wikiStaleCheckQueue: Queue | undefined;
let aiBackgroundJobsQueue: Queue | undefined;

export function getEmailQueue() {
  emailQueue ??= new Queue(EMAIL_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions,
  });
  return emailQueue;
}

export function getMaintenanceQueue() {
  maintenanceQueue ??= new Queue(MAINTENANCE_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions,
  });
  return maintenanceQueue;
}

export function getWikiReindexQueue() {
  wikiReindexQueue ??= new Queue(WIKI_REINDEX_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions: wikiJobOptions,
  });
  return wikiReindexQueue;
}

export function getWikiConvertQueue() {
  wikiConvertQueue ??= new Queue(WIKI_CONVERT_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions: wikiJobOptions,
  });
  return wikiConvertQueue;
}

export function getWikiStaleCheckQueue() {
  wikiStaleCheckQueue ??= new Queue(WIKI_STALE_CHECK_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions: wikiJobOptions,
  });
  return wikiStaleCheckQueue;
}

export function getAiBackgroundJobsQueue() {
  aiBackgroundJobsQueue ??= new Queue(AI_BACKGROUND_JOBS_QUEUE_NAME, {
    connection: bullConnection,
    defaultJobOptions: wikiJobOptions,
  });
  return aiBackgroundJobsQueue;
}

export type WikiReindexJobData = {
  pageId: string;
  workspaceId: string;
  boardId: string | null;
  version?: number;
};

export type WikiConvertJobData = {
  jobRunId: string;
  workspaceId: string;
  documentId: string;
  createdBy: string;
};

export type WikiStaleCheckJobData = {
  workspaceId: string;
  boardId?: string | null;
  cardId?: string | null;
};

export type AiBackgroundJobData = {
  jobRunId: string;
  workspaceId: string;
  boardId?: string | null;
  type: string;
  payload?: Record<string, unknown>;
};

export async function enqueueWikiReindex(
  data: WikiReindexJobData,
  options?: { delayMs?: number },
) {
  const queue = getWikiReindexQueue();
  const jobId = data.version === undefined
    ? `wiki-reindex-${data.pageId}`
    : `wiki-reindex-${data.pageId}-${data.version}`;
  const delay = options?.delayMs ?? WIKI_REINDEX_DEBOUNCE_MS;

  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'delayed' || state === 'waiting') {
      if (delay === 0) {
        try {
          await existing.promote();
        } catch {
          // If it already moved out of delayed state, ignore cleanly
        }
      }
      return existing;
    }
    if (state === 'completed' || state === 'failed') {
      await existing.remove().catch(() => undefined);
    }
  }

  return queue.add('reindex-page', data, { jobId, delay });
}

export async function enqueueWikiConvert(data: WikiConvertJobData) {
  return getWikiConvertQueue().add('convert-document', data, {
    jobId: `wiki-convert-${data.jobRunId}`,
  });
}

export async function enqueueWikiStaleCheck(data: WikiStaleCheckJobData) {
  const scope = data.cardId ? `card-${data.cardId}` : data.boardId ? `board-${data.boardId}` : `ws-${data.workspaceId}`;
  return getWikiStaleCheckQueue().add('check-stale', data, {
    jobId: `wiki-stale-${scope}`,
    removeOnComplete: true,
  });
}

export async function enqueueAiBackgroundJob(data: AiBackgroundJobData) {
  return getAiBackgroundJobsQueue().add(data.type.toLowerCase(), data, {
    jobId: `ai-job-${data.jobRunId}`,
  });
}

export async function enqueueEmail(message: EmailMessage, idempotencyKey: string) {
  const jobId = createHash('sha256').update(idempotencyKey).digest('hex');
  return getEmailQueue().add('send-email', { message }, { jobId });
}

export async function enqueueMaintenanceRun(jobId?: string) {
  return getMaintenanceQueue().add('run-maintenance', {}, jobId ? { jobId } : undefined);
}

export async function closeQueues() {
  await Promise.all([
    emailQueue?.close(),
    maintenanceQueue?.close(),
    wikiReindexQueue?.close(),
    wikiConvertQueue?.close(),
    wikiStaleCheckQueue?.close(),
    aiBackgroundJobsQueue?.close(),
  ]);
  emailQueue = undefined;
  maintenanceQueue = undefined;
  wikiReindexQueue = undefined;
  wikiConvertQueue = undefined;
  wikiStaleCheckQueue = undefined;
  aiBackgroundJobsQueue = undefined;
}
