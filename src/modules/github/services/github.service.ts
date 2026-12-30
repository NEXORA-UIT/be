import { runBoardTransaction } from '../../boards/services/board-transaction.service.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  GitActivityType,
  ListStatusGroup,
  OAuthProvider,
  Prisma,
  type CardGitActivity,
  type GitHubConnection,
} from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { emitBoardChange } from '../../../infrastructure/realtime/events.js';
import {
  githubApi as defaultGithubApi,
  type GitHubApi,
} from '../../../infrastructure/github/github-api.client.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
} from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { decryptSecret, encryptSecret } from '../../../shared/utils/crypto.util.js';
import { redactSecrets } from '../../knowledge-base/utils/secret-redaction.util.js';

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CARD_KEY_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const MAX_PR_DIFF_CHARS = 24_000;

export function webhookPublicUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = env.GITHUB_WEBHOOK_PUBLIC_URL?.trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:') return null;
    if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)) return null;
    return `${url.origin}/api/v1/github/webhooks`;
  } catch {
    return null;
  }
}

export function webhookDisplayUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const publicUrl = webhookPublicUrl(env);
  if (publicUrl) return publicUrl;
  const fallbackBase = env.API_PUBLIC_URL?.trim();
  if (!fallbackBase) return null;
  try {
    const url = new URL(fallbackBase);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}/api/v1/github/webhooks`;
  } catch {
    return null;
  }
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`,
  );
  const received = Buffer.from(signatureHeader);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function extractCardKeys(...texts: Array<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of (text ?? '').matchAll(CARD_KEY_PATTERN)) found.add(match[0]);
  }
  return [...found];
}

export function serializeConnection(
  connection: GitHubConnection & { hasOAuth?: boolean },
) {
  return {
    id: connection.id,
    boardId: connection.boardId,
    repoOwner: connection.repoOwner,
    repoName: connection.repoName,
    repoFullName: connection.repoFullName,
    defaultBranch: connection.defaultBranch,
    webhookUrl: webhookDisplayUrl(),
    webhookStatus: connection.webhookStatus,
    authMode: connection.accessTokenEncrypted ? 'PAT' : 'OAUTH',
    hasToken: Boolean(connection.accessTokenEncrypted) || Boolean(connection.hasOAuth),
    lastSyncedAt: connection.lastSyncedAt,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

export function serializeActivity(
  activity: CardGitActivity & { connection?: { repoFullName: string } | null },
) {
  const identifier =
    activity.activityType === GitActivityType.COMMIT
      ? activity.externalId.split('#')[0]!.slice(0, 7)
      : `#${activity.externalId.split('#')[0]}`;
  return {
    id: activity.id,
    cardId: activity.cardId,
    connectionId: activity.connectionId,
    repoFullName: activity.connection?.repoFullName ?? null,
    type: activity.activityType,
    activityType: activity.activityType,
    externalId: activity.externalId,
    identifier,
    message: activity.title,
    title: activity.title,
    author: activity.authorName,
    authorName: activity.authorName,
    authorAvatarUrl: activity.authorAvatarUrl,
    branchName: activity.branchName,
    prState: activity.prState,
    url: activity.url,
    timestamp: activity.occurredAt,
    occurredAt: activity.occurredAt,
  };
}

async function resolveToken(
  connection: Pick<GitHubConnection, 'accessTokenEncrypted' | 'connectedBy'>,
): Promise<string> {
  try {
    if (connection.accessTokenEncrypted) return decryptSecret(connection.accessTokenEncrypted);
    const account = await prisma.oAuthAccount.findUnique({
      where: {
        userId_provider: { userId: connection.connectedBy, provider: OAuthProvider.GITHUB },
      },
      select: { accessTokenEncrypted: true },
    });
    if (account?.accessTokenEncrypted) return decryptSecret(account.accessTokenEncrypted);
  } catch {
    throw new AppError(401, 'GITHUB_TOKEN_INVALID', 'Stored GitHub credentials cannot be used');
  }
  throw new AppError(401, 'GITHUB_TOKEN_REQUIRED', 'No GitHub credentials are available');
}

async function boardCardsByKey(boardId: string, keys: string[]) {
  if (!keys.length) return [];
  return prisma.card.findMany({
    where: { boardId, cardKey: { in: keys }, deletedAt: null },
    select: { id: true, cardKey: true },
  });
}

type ActivityInput = {
  type: GitActivityType;
  externalId: string;
  title: string;
  url: string;
  authorName: string | null;
  authorAvatarUrl: string | null;
  branchName: string | null;
  prState: string | null;
  occurredAt: Date;
  text: string;
};

async function upsertActivity(connection: GitHubConnection, input: ActivityInput) {
  const cards = await boardCardsByKey(connection.boardId, extractCardKeys(input.text));
  const targets: Array<{ id: string | null }> = cards.length ? cards : [{ id: null }];
  const saved: Array<{ activity: CardGitActivity; cardId: string | null }> = [];
  for (const card of targets) {
    const externalId = card.id ? `${input.externalId}#${card.id}` : input.externalId;
    const data = {
      cardId: card.id,
      title: input.title.slice(0, 500),
      url: input.url,
      authorName: input.authorName,
      authorAvatarUrl: input.authorAvatarUrl,
      branchName: input.branchName,
      prState: input.prState,
      occurredAt: input.occurredAt,
    };
    const activity = await prisma.cardGitActivity.upsert({
      where: {
        connectionId_activityType_externalId: {
          connectionId: connection.id,
          activityType: input.type,
          externalId,
        },
      },
      update: data,
      create: { connectionId: connection.id, activityType: input.type, externalId, ...data },
    });
    saved.push({ activity, cardId: card.id });
  }
  return saved;
}

export async function listConnections(userId: string, boardId: string) {
  await requireBoardAccess(userId, boardId);
  const rows = await prisma.gitHubConnection.findMany({
    where: { boardId },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((row) => serializeConnection(row));
}

export async function createConnection(
  userId: string,
  boardId: string,
  input: { repoFullName: string; personalAccessToken?: string; webhookSecret?: string },
  api: GitHubApi = defaultGithubApi,
) {
  await requireBoardWriteAccess(userId, boardId);
  const fullName = input.repoFullName.trim().replace(/^https:\/\/github\.com\//, '');
  if (!REPO_PATTERN.test(fullName)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'repoFullName must look like owner/repo');
  }

  const pat = input.personalAccessToken?.trim();
  let token = pat;
  if (!token) {
    const account = await prisma.oAuthAccount.findUnique({
      where: { userId_provider: { userId, provider: OAuthProvider.GITHUB } },
      select: { accessTokenEncrypted: true },
    });
    if (!account?.accessTokenEncrypted) {
      throw new AppError(
        400,
        'GITHUB_TOKEN_REQUIRED',
        'Connect GitHub via OAuth or provide a fine-grained personal access token',
      );
    }
    token = decryptSecret(account.accessTokenEncrypted);
  }

  const repo = await api.getRepo(token, fullName);
  const [repoOwner, repoName] = repo.fullName.split('/') as [string, string];
  const existing = await prisma.gitHubConnection.findUnique({
    where: { boardId_repoFullName: { boardId, repoFullName: repo.fullName } },
  });
  if (existing) throw new AppError(409, 'CONFLICT', 'Repository is already connected');

  const secret = input.webhookSecret?.trim() || randomBytes(24).toString('hex');
  let webhookStatus = 'LOCAL_SKIPPED';
  let webhookId: bigint | null = null;
  const url = webhookPublicUrl();
  if (url) {
    try {
      const hook = await api.createWebhook(token, repo.fullName, url, secret);
      webhookId = BigInt(hook.id);
      webhookStatus = 'ACTIVE';
    } catch {
      webhookStatus = 'FAILED';
    }
  }

  const created = await prisma.gitHubConnection.create({
    data: {
      boardId,
      connectedBy: userId,
      repoOwner,
      repoName,
      repoFullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      webhookId,
      webhookSecret: encryptSecret(secret),
      accessTokenEncrypted: pat ? encryptSecret(pat) : null,
      webhookStatus,
    },
  });
  return serializeConnection(created);
}

async function loadConnection(
  userId: string,
  boardId: string,
  connectionId: string,
  write: boolean,
) {
  if (write) await requireBoardWriteAccess(userId, boardId);
  else await requireBoardAccess(userId, boardId);
  const connection = await prisma.gitHubConnection.findFirst({
    where: { id: connectionId, boardId },
  });
  if (!connection) throw accessErrors.notFound('GitHub connection');
  return connection;
}

export async function deleteConnection(
  userId: string,
  boardId: string,
  connectionId: string,
  api: GitHubApi = defaultGithubApi,
) {
  const connection = await loadConnection(userId, boardId, connectionId, true);
  if (connection.webhookId && connection.webhookStatus === 'ACTIVE') {
    try {
      await api.deleteWebhook(
        await resolveToken(connection),
        connection.repoFullName,
        Number(connection.webhookId),
      );
    } catch {
      // Best effort: the local disconnect must still succeed.
    }
  }
  await prisma.gitHubConnection.delete({ where: { id: connection.id } });
  return { id: connection.id, deleted: true };
}

export async function syncConnection(
  userId: string,
  boardId: string,
  connectionId: string,
  api: GitHubApi = defaultGithubApi,
) {
  const connection = await loadConnection(userId, boardId, connectionId, true);
  return syncConnectionRecord(connection, api);
}

export async function syncConnectionRecord(
  connection: GitHubConnection,
  api: GitHubApi = defaultGithubApi,
) {
  const token = await resolveToken(connection);
  const [commits, pulls] = await Promise.all([
    api.listCommits(token, connection.repoFullName, 30),
    api.listPullRequests(token, connection.repoFullName, 30),
  ]);
  for (const commit of commits) {
    await upsertActivity(connection, {
      type: GitActivityType.COMMIT,
      externalId: commit.sha,
      title: commit.message.split('\n')[0] ?? commit.message,
      url: commit.url,
      authorName: commit.authorName,
      authorAvatarUrl: commit.authorAvatarUrl,
      branchName: connection.defaultBranch,
      prState: null,
      occurredAt: new Date(commit.date),
      text: commit.message,
    });
  }
  for (const pull of pulls) {
    await upsertActivity(connection, {
      type: GitActivityType.PULL_REQUEST,
      externalId: String(pull.number),
      title: pull.title,
      url: pull.url,
      authorName: pull.authorName,
      authorAvatarUrl: pull.authorAvatarUrl,
      branchName: pull.branchName,
      prState: pull.state,
      occurredAt: new Date(pull.updatedAt),
      text: `${pull.title}\n${pull.body ?? ''}\n${pull.branchName ?? ''}`,
    });
  }
  const lastSyncedAt = new Date();
  await prisma.gitHubConnection.update({
    where: { id: connection.id },
    data: { lastSyncedAt },
  });
  await emitBoardChange(connection.boardId, 'CARD_DETAILS_CHANGED').catch(() => undefined);
  return {
    connectionId: connection.id,
    commitsSynced: commits.length,
    pullRequestsSynced: pulls.length,
    lastSyncedAt,
  };
}

export async function getCardGitActivity(userId: string, cardId: string) {
  const card = await prisma.card.findFirst({
    where: { id: cardId, deletedAt: null },
    select: { boardId: true },
  });
  if (!card) throw accessErrors.notFound('Card');
  await requireBoardAccess(userId, card.boardId);
  const rows = await prisma.cardGitActivity.findMany({
    where: { cardId },
    orderBy: { occurredAt: 'desc' },
    take: 100,
    include: { connection: { select: { repoFullName: true } } },
  });
  return rows.map(serializeActivity);
}

async function autoTransition(
  cardId: string,
  boardId: string,
  event: 'opened' | 'merged',
  actorId: string,
) {
  return runBoardTransaction(async (tx) => {
    const currentCard = await tx.card.findFirst({
      where: { id: cardId, boardId, deletedAt: null, archivedAt: null },
      select: { listId: true, updatedAt: true, list: { select: { statusGroup: true } } },
    });
    if (!currentCard) return false;
    const current = currentCard.list.statusGroup;
    if (event === 'opened' && current !== ListStatusGroup.TODO) return false;
    if (event === 'merged') {
      if (current === ListStatusGroup.DONE) return false;
      const blocker = await tx.cardDependency.findFirst({
        where: {
          cardId,
          dependsOnCard: { deletedAt: null, list: { statusGroup: { not: ListStatusGroup.DONE } } },
        },
        select: { id: true },
      });
      if (blocker) return false;
    }
    const group = event === 'opened' ? ListStatusGroup.IN_PROGRESS : ListStatusGroup.DONE;
    const list = await tx.list.findFirst({
      where: { boardId, statusGroup: group, archivedAt: null },
      orderBy: { position: 'asc' },
    });
    if (!list) return false;
    const last = await tx.card.aggregate({
      where: { listId: list.id, deletedAt: null },
      _max: { position: true },
    });
    await tx.card.update({
      where: { id: cardId, deletedAt: null },
      data: {
        listId: list.id,
        position: (last._max.position ?? 0) + 1024,
        updatedAt: new Date(Math.max(Date.now(), currentCard.updatedAt.getTime() + 1)),
      },
    });
    await tx.activityLog.create({
      data: {
        boardId,
        cardId,
        actorId,
        action: 'CARD_MOVED',
        details: {
          source: 'GITHUB_WEBHOOK',
          fromListId: currentCard.listId,
          toListId: list.id,
          toStatusGroup: group,
        },
      },
    });
    return true;
  });
}

type PushPayload = {
  ref?: string;
  repository?: { full_name?: string };
  commits?: Array<{
    id: string;
    message: string;
    url: string;
    timestamp?: string;
    author?: { username?: string; name?: string };
  }>;
};
type PullPayload = {
  action?: string;
  repository?: { full_name?: string };
  pull_request?: {
    number: number;
    title: string;
    body?: string | null;
    html_url: string;
    state: string;
    merged?: boolean;
    updated_at?: string;
    user?: { login?: string; avatar_url?: string };
    head?: { ref?: string };
  };
};

export async function handleWebhook(input: {
  rawBody: Buffer;
  event: string | undefined;
  signature: string | undefined;
}) {
  let payload: PushPayload & PullPayload;
  try {
    payload = JSON.parse(input.rawBody.toString('utf8')) as PushPayload & PullPayload;
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload');
  }
  const fullName = payload.repository?.full_name;
  if (!fullName) throw new AppError(400, 'VALIDATION_ERROR', 'Missing repository');

  const candidates = await prisma.gitHubConnection.findMany({
    where: { repoFullName: { equals: fullName, mode: 'insensitive' }, webhookStatus: { not: 'REVOKED' } },
  });
  const verified = candidates.filter((c) => {
    try {
      return c.webhookSecret
        ? verifyWebhookSignature(input.rawBody, input.signature, decryptSecret(c.webhookSecret))
        : false;
    } catch {
      return false;
    }
  });
  if (!verified.length) throw new AppError(401, 'UNAUTHORIZED', 'Invalid webhook signature');
  if (input.event === 'ping') return { processed: 0, moved: 0 };

  let processed = 0;
  let moved = 0;
  for (const connection of verified) {
    if (input.event === 'push') {
      const branch = payload.ref?.replace(/^refs\/heads\//, '') ?? null;
      for (const commit of payload.commits ?? []) {
        await upsertActivity(connection, {
          type: GitActivityType.COMMIT,
          externalId: commit.id,
          title: commit.message.split('\n')[0] ?? commit.message,
          url: commit.url,
          authorName: commit.author?.username ?? commit.author?.name ?? null,
          authorAvatarUrl: null,
          branchName: branch,
          prState: null,
          occurredAt: commit.timestamp ? new Date(commit.timestamp) : new Date(),
          text: commit.message,
        });
        processed++;
      }
    } else if (input.event === 'pull_request' && payload.pull_request) {
      const pr = payload.pull_request;
      const state = pr.merged ? 'MERGED' : pr.state === 'open' ? 'OPEN' : 'CLOSED';
      const saved = await upsertActivity(connection, {
        type: GitActivityType.PULL_REQUEST,
        externalId: String(pr.number),
        title: pr.title,
        url: pr.html_url,
        authorName: pr.user?.login ?? null,
        authorAvatarUrl: pr.user?.avatar_url ?? null,
        branchName: pr.head?.ref ?? null,
        prState: state,
        occurredAt: pr.updated_at ? new Date(pr.updated_at) : new Date(),
        text: `${pr.title}\n${pr.body ?? ''}\n${pr.head?.ref ?? ''}`,
      });
      processed++;
      const transition =
        payload.action === 'opened' || payload.action === 'reopened'
          ? 'opened'
          : payload.action === 'closed' && pr.merged
            ? 'merged'
            : null;
      if (transition) {
        for (const { cardId } of saved) {
          if (
            cardId &&
            (await autoTransition(cardId, connection.boardId, transition, connection.connectedBy))
          ) {
            moved++;
          }
        }
      }
    }
    if (processed > 0) {
      await emitBoardChange(
        connection.boardId,
        moved > 0 ? 'CARD_MOVED' : 'CARD_DETAILS_CHANGED',
      ).catch(() => undefined);
    }
  }
  return { processed, moved };
}

// ---- Internal (AI service) read APIs ----

async function boardConnections(boardId: string, repo?: string) {
  const rows = await prisma.gitHubConnection.findMany({
    where: {
      boardId,
      ...(repo ? { repoFullName: { equals: repo, mode: 'insensitive' as const } } : {}),
    },
    orderBy: { createdAt: 'asc' },
  });
  return rows;
}

async function requireInternalConnection(boardId: string, repo: string | undefined) {
  if (!repo) throw new AppError(400, 'VALIDATION_ERROR', 'repo query parameter is required');
  const [connection] = await boardConnections(boardId, repo);
  if (!connection) throw accessErrors.notFound('GitHub connection');
  if (connection.webhookStatus === 'REVOKED') {
    throw new AppError(401, 'GITHUB_TOKEN_INVALID', 'GitHub integration was revoked');
  }
  return connection;
}

export async function internalListRepos(boardId: string) {
  const board = await prisma.board.findUnique({ where: { id: boardId }, select: { id: true } });
  if (!board) throw accessErrors.notFound('Board');
  const rows = await boardConnections(boardId);
  return {
    board_id: boardId,
    repos: rows.map((r) => ({
      repository: r.repoFullName,
      default_branch: r.defaultBranch ?? 'main',
      webhook_status: r.webhookStatus,
      is_active: r.webhookStatus !== 'REVOKED',
      last_synced_at: r.lastSyncedAt?.toISOString() ?? null,
    })),
  };
}

export async function internalTree(
  boardId: string,
  repo: string | undefined,
  path: string,
  api: GitHubApi = defaultGithubApi,
) {
  const connection = await requireInternalConnection(boardId, repo);
  const branch = connection.defaultBranch ?? 'main';
  const tree = await api.getTree(
    await resolveToken(connection),
    connection.repoFullName,
    branch,
    path,
  );
  return {
    board_id: boardId,
    repository: connection.repoFullName,
    branch,
    path,
    truncated: tree.truncated,
    entries: tree.entries,
  };
}

export async function internalFile(
  boardId: string,
  repo: string | undefined,
  path: string | undefined,
  startLine?: number,
  endLine?: number,
  api: GitHubApi = defaultGithubApi,
) {
  if (!path) throw new AppError(400, 'VALIDATION_ERROR', 'path query parameter is required');
  const connection = await requireInternalConnection(boardId, repo);
  const branch = connection.defaultBranch ?? 'main';
  const file = await api.getFile(
    await resolveToken(connection),
    connection.repoFullName,
    branch,
    path,
  );
  const lines = file.content.split('\n');
  const start = Math.max(1, startLine ?? 1);
  const end = Math.min(lines.length, endLine ?? Math.min(lines.length, start + 399));
  const slice = lines.slice(start - 1, end);
  return {
    board_id: boardId,
    repository: connection.repoFullName,
    branch,
    path,
    start_line: start,
    end_line: end,
    truncated: end < lines.length,
    content: slice.join('\n'),
    url: file.url,
  };
}

export async function internalActivity(boardId: string, repo: string | undefined, limit: number) {
  const connections = await boardConnections(boardId, repo);
  if (repo && !connections.length) throw accessErrors.notFound('GitHub connection');
  const rows = await prisma.cardGitActivity.findMany({
    where: { connectionId: { in: connections.map((c) => c.id) } },
    orderBy: { occurredAt: 'desc' },
    take: limit,
    include: {
      connection: { select: { repoFullName: true } },
      card: { select: { id: true, cardKey: true } },
    },
  });
  return {
    board_id: boardId,
    repository: repo ? (connections[0]?.repoFullName ?? null) : null,
    items: rows.map((a) => ({
      repository: a.connection.repoFullName,
      card_id: a.card?.id ?? null,
      card_key: a.card?.cardKey ?? null,
      kind: a.activityType === GitActivityType.COMMIT ? 'commit' : 'pull_request',
      identifier:
        a.activityType === GitActivityType.COMMIT
          ? a.externalId.split('#')[0]!.slice(0, 7)
          : a.externalId.split('#')[0],
      title: a.title,
      author: a.authorName,
      branch: a.branchName,
      state: a.prState ? a.prState.toLowerCase() : null,
      url: a.url,
      timestamp: a.occurredAt.toISOString(),
    })),
  };
}

export async function internalPullDiff(
  boardId: string,
  repo: string | undefined,
  pullNumber: number,
  api: GitHubApi = defaultGithubApi,
) {
  let connection: GitHubConnection | undefined;
  if (repo) {
    connection = await requireInternalConnection(boardId, repo);
  } else {
    const connections = await boardConnections(boardId);
    if (!connections.length) throw accessErrors.notFound('GitHub connection');
    const matched = await prisma.cardGitActivity.findFirst({
      where: {
        connectionId: { in: connections.map((c) => c.id) },
        activityType: GitActivityType.PULL_REQUEST,
        OR: [{ externalId: String(pullNumber) }, { externalId: { startsWith: `${pullNumber}#` } }],
      },
      select: { connectionId: true },
    });
    connection = connections.find((c) => c.id === matched?.connectionId) ?? connections[0];
    if (!connection) throw accessErrors.notFound('GitHub connection');
    if (connection.webhookStatus === 'REVOKED') {
      throw new AppError(401, 'GITHUB_TOKEN_INVALID', 'GitHub integration was revoked');
    }
  }

  const pr = await api.getPullRequestDiff(
    await resolveToken(connection),
    connection.repoFullName,
    pullNumber,
  );
  const redacted = redactSecrets(pr.diff);
  const truncated = redacted.length > MAX_PR_DIFF_CHARS;
  return {
    board_id: boardId,
    repo: connection.repoFullName,
    pull_number: pr.number,
    title: redactSecrets(pr.title),
    state: pr.state.toLowerCase(),
    url: pr.url,
    diff_text: truncated ? redacted.slice(0, MAX_PR_DIFF_CHARS) : redacted,
    truncated,
  };
}

export type { Prisma };
