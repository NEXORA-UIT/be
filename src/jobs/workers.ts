import { Worker } from 'bullmq';
import {
  AI_BACKGROUND_JOBS_QUEUE_NAME,
  bullConnection,
  closeQueues,
  EMAIL_QUEUE_NAME,
  getMaintenanceQueue,
  MAINTENANCE_QUEUE_NAME,
  WIKI_CONVERT_QUEUE_NAME,
  WIKI_REINDEX_QUEUE_NAME,
  WIKI_STALE_CHECK_QUEUE_NAME,
} from '../infrastructure/queue/queue.client.js';
import { sendEmail } from '../infrastructure/email/email.client.js';
import {
  processAiBackgroundJob,
  processWikiConvertJob,
  processWikiReindexJob,
  processWikiStaleCheckJob,
} from '../modules/wiki/services/wiki-async.service.js';
import { processAutoWikiDiffJob } from '../modules/wiki/services/wiki-hitl.service.js';
import { runScheduledJobs } from './scheduled-jobs.js';

const WORKER_CONCURRENCY = 5;
const MAINTENANCE_INTERVAL_MS = 5 * 60_000;

export async function startWorkers() {
  const emailWorker = new Worker(
    EMAIL_QUEUE_NAME,
    async (job) => {
      if (job.name !== 'send-email') throw new Error(`Unsupported email job: ${job.name}`);
      await sendEmail(job.data.message);
    },
    { connection: bullConnection, concurrency: WORKER_CONCURRENCY },
  );

  const maintenanceWorker = new Worker(
    MAINTENANCE_QUEUE_NAME,
    async (job) => {
      if (job.name !== 'run-maintenance') {
        throw new Error(`Unsupported maintenance job: ${job.name}`);
      }
      const result = await runScheduledJobs();
      console.log(JSON.stringify({ jobId: job.id, ...result }));
      if (result.failed) throw new Error('One or more maintenance tasks failed');
      return result;
    },
    { connection: bullConnection, concurrency: 1 },
  );

  const wikiReindexWorker = new Worker(
    WIKI_REINDEX_QUEUE_NAME,
    async (job) => {
      const maxAttempts = job.opts.attempts ?? 3;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      return processWikiReindexJob(job.data, { isFinalAttempt });
    },
    { connection: bullConnection, concurrency: WORKER_CONCURRENCY },
  );

  const wikiConvertWorker = new Worker(
    WIKI_CONVERT_QUEUE_NAME,
    async (job) => processWikiConvertJob(job.data),
    { connection: bullConnection, concurrency: 2 },
  );

  const wikiStaleCheckWorker = new Worker(
    WIKI_STALE_CHECK_QUEUE_NAME,
    async (job) => processWikiStaleCheckJob(job.data),
    { connection: bullConnection, concurrency: 2 },
  );

  const aiBackgroundJobsWorker = new Worker(
    AI_BACKGROUND_JOBS_QUEUE_NAME,
    async (job) => {
      if (job.data?.type === 'AUTO_WIKI_DIFF' && job.data?.payload?.pageId) {
        if (typeof job.data?.payload?.requestedBy !== 'string' || !job.data.payload.requestedBy) {
          throw new Error('AUTO_WIKI_DIFF job is missing requestedBy');
        }
        return processAutoWikiDiffJob({
          jobRunId: job.data.jobRunId,
          workspaceId: job.data.workspaceId,
          pageId: String(job.data.payload.pageId),
          requestedBy: job.data.payload.requestedBy,
        });
      }
      return processAiBackgroundJob(job.data);
    },
    { connection: bullConnection, concurrency: 2 },
  );

  const allWorkers = [
    emailWorker,
    maintenanceWorker,
    wikiReindexWorker,
    wikiConvertWorker,
    wikiStaleCheckWorker,
    aiBackgroundJobsWorker,
  ];

  for (const worker of allWorkers) {
    worker.on('failed', (job, error) => {
      console.error('Background job attempt failed:', {
        queue: worker.name,
        jobId: job?.id,
        jobName: job?.name,
        error: error.message,
      });
    });
    worker.on('error', (error) => {
      console.error(`BullMQ worker ${worker.name} error:`, error.message);
    });
  }

  await getMaintenanceQueue().upsertJobScheduler(
    'core-maintenance-every-five-minutes',
    { every: MAINTENANCE_INTERVAL_MS },
    { name: 'run-maintenance', data: {} },
  );

  return {
    close: async () => {
      await Promise.all(allWorkers.map((worker) => worker.close()));
      await closeQueues();
    },
  };
}
