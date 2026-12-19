import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { BoardRole, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import type { GitHubApi } from '../../src/infrastructure/github/github-api.client.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';
import { githubInternalRouter, githubRouter } from '../../src/modules/github/routes/index.js';
import {
  createConnection,
  extractCardKeys,
  syncConnection,
  verifyWebhookSignature,
  webhookPublicUrl,
} from '../../src/modules/github/services/github.service.js';
import { errorMiddleware } from '../../src/shared/middlewares/error.middleware.js';
import { decryptSecret } from '../../src/shared/utils/crypto.util.js';

const fakeApi: GitHubApi = {
  getRepo: async (_t, full) => ({ fullName: full, defaultBranch: 'main', private: false }),
  listCommits: async () => [
    {
      sha: 'abcdef1234567890',
      message: 'fix: CARD-001 handle sync\n\nbody',
      url: 'https://github.com/o/r/commit/abcdef1',
      authorName: 'dev',
      authorAvatarUrl: null,
      date: new Date().toISOString(),
    },
  ],
  listPullRequests: async () => [
    {
      number: 7,
      title: 'CARD-001 add feature',
      body: null,
      url: 'https://github.com/o/r/pull/7',
      state: 'OPEN',
      authorName: 'dev',
      authorAvatarUrl: null,
      branchName: 'feat/x',
      updatedAt: new Date().toISOString(),
    },
  ],
  createWebhook: async () => ({ id: 1 }),
  deleteWebhook: async () => undefined,
  getTree: async () => ({ entries: [{ path: 'src/app.ts', type: 'file' }], truncated: false }),
  getFile: async () => ({ content: 'a\nb\nc', size: 5, url: 'https://github.com/o/r/blob/main/x' }),
};

describe('GitHub multi-repo, webhook HMAC, sync, internal APIs (be#11)', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let server: Server;
  let baseUrl: string;

  before(async () => {
    process.env.INTERNAL_SERVICE_KEY = 'internal-test-key-123';
    const app = express();
    app.use('/api/v1/github/webhooks', express.raw({ type: 'application/json', limit: '2mb' }));
    app.use(express.json({ limit: '32kb' }));
    app.use('/api/v1/internal', githubInternalRouter);
    app.use('/api/v1', githubRouter);
    app.use(errorMiddleware);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
  });

  after(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function actor(name: string) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@gh.test`, fullName: name },
    });
    userIds.push(user.id);
    return { user, token: (await issueTokens(user.id)).accessToken };
  }

  it('unit: HMAC, card key extraction, local webhook url', () => {
    const body = Buffer.from('{"a":1}');
    const sig = `sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`;
    assert.equal(verifyWebhookSignature(body, sig, 's3cret'), true);
    assert.equal(verifyWebhookSignature(body, sig, 'other'), false);
    assert.equal(verifyWebhookSignature(body, undefined, 's3cret'), false);
    assert.deepEqual(extractCardKeys('fix CARD-001 and CARD-12, not abc-1'), [
      'CARD-001',
      'CARD-12',
    ]);
    assert.equal(webhookPublicUrl({ GITHUB_WEBHOOK_PUBLIC_URL: 'http://localhost:3000' }), null);
    assert.equal(
      webhookPublicUrl({ GITHUB_WEBHOOK_PUBLIC_URL: 'https://api.example.com/' }),
      'https://api.example.com/api/v1/github/webhooks',
    );
  });

  it('connects multiple repos, syncs without moving cards, handles signed webhooks and internal APIs', async () => {
    const owner = await actor('gh-owner');
    const member = await actor('gh-member');
    const workspace = await createWorkspace(owner.user.id, { name: `GH ${randomUUID()}` });
    workspaceIds.push(workspace.id);
    await prisma.workspaceMembership.create({
      data: { workspaceId: workspace.id, userId: member.user.id, role: WorkspaceRole.MEMBER },
    });
    const board = await createBoard(owner.user.id, workspace.id, {
      name: `GH Board ${randomUUID()}`,
    });
    await prisma.boardMembership.create({
      data: { boardId: board.id, userId: member.user.id, role: BoardRole.MEMBER },
    });
    const todo = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'TODO' },
    });
    const card = await prisma.card.create({
      data: { boardId: board.id, listId: todo.id, cardKey: 'CARD-001', title: 'Linked' },
    });
    const blocker = await prisma.card.create({
      data: { boardId: board.id, listId: todo.id, cardKey: 'CARD-002', title: 'Blocker' },
    });

    // Multi-repo with PAT; PAT is encrypted at rest and never returned.
    const first = await createConnection(
      owner.user.id,
      board.id,
      {
        repoFullName: 'octo/alpha',
        personalAccessToken: 'github_pat_FAKEFAKEFAKE',
        webhookSecret: 'whsec_12345678',
      },
      fakeApi,
    );
    await createConnection(
      owner.user.id,
      board.id,
      { repoFullName: 'octo/beta', personalAccessToken: 'github_pat_FAKEFAKEFAKE' },
      fakeApi,
    );
    assert.equal(first.webhookStatus, 'LOCAL_SKIPPED');
    assert.ok(!JSON.stringify(first).includes('FAKEFAKE'));
    const stored = await prisma.gitHubConnection.findUniqueOrThrow({ where: { id: first.id } });
    assert.ok(!stored.accessTokenEncrypted!.includes('FAKEFAKE'));
    assert.equal(decryptSecret(stored.accessTokenEncrypted!), 'github_pat_FAKEFAKEFAKE');
    await assert.rejects(
      createConnection(
        owner.user.id,
        board.id,
        { repoFullName: 'octo/alpha', personalAccessToken: 'github_pat_FAKEFAKEFAKE' },
        fakeApi,
      ),
    );
    await assert.rejects(
      createConnection(
        member.user.id,
        board.id,
        { repoFullName: 'octo/gamma', personalAccessToken: 'github_pat_FAKEFAKEFAKE' },
        fakeApi,
      ),
    );

    const list = await fetch(`${baseUrl}/boards/${board.id}/github/connections`, {
      headers: { authorization: `Bearer ${member.token}` },
    });
    assert.equal(list.status, 200);
    assert.equal(((await list.json()) as { data: unknown[] }).data.length, 2);

    // Sync Now: upserts activity, does NOT move cards.
    const result = await syncConnection(owner.user.id, board.id, first.id, fakeApi);
    assert.equal(result.commitsSynced, 1);
    assert.equal(result.pullRequestsSynced, 1);
    assert.equal((await prisma.card.findUniqueOrThrow({ where: { id: card.id } })).listId, todo.id);
    const activityRes = await fetch(`${baseUrl}/cards/${card.id}/git-activity`, {
      headers: { authorization: `Bearer ${member.token}` },
    });
    const activity = (
      (await activityRes.json()) as { data: Array<{ type: string; prState: string | null }> }
    ).data;
    assert.equal(activity.length, 2);
    await syncConnection(owner.user.id, board.id, first.id, fakeApi); // idempotent
    assert.equal(await prisma.cardGitActivity.count({ where: { cardId: card.id } }), 2);

    // Webhook HMAC
    const post = (payload: object, secret: string, event = 'pull_request') => {
      const raw = JSON.stringify(payload);
      return fetch(`${baseUrl}/github/webhooks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        },
        body: raw,
      });
    };
    const pr = (action: string, merged: boolean) => ({
      action,
      repository: { full_name: 'octo/alpha' },
      pull_request: {
        number: 7,
        title: 'CARD-001 add feature',
        body: null,
        html_url: 'https://github.com/octo/alpha/pull/7',
        state: action === 'closed' ? 'closed' : 'open',
        merged,
        updated_at: new Date().toISOString(),
        user: { login: 'dev' },
        head: { ref: 'feat/x' },
      },
    });
    assert.equal((await post(pr('opened', false), 'wrong-secret')).status, 401);
    assert.equal((await post(pr('opened', false), 'whsec_12345678')).status, 200);
    const inProgress = await prisma.card.findUniqueOrThrow({
      where: { id: card.id },
      include: { list: true },
    });
    assert.equal(inProgress.list.statusGroup, 'IN_PROGRESS');

    // Merge blocked while dependency unmet, then allowed.
    await prisma.cardDependency.create({ data: { cardId: card.id, dependsOnCardId: blocker.id } });
    await post(pr('closed', true), 'whsec_12345678');
    assert.equal(
      (await prisma.card.findUniqueOrThrow({ where: { id: card.id }, include: { list: true } }))
        .list.statusGroup,
      'IN_PROGRESS',
    );
    const done = await prisma.list.findFirstOrThrow({
      where: { boardId: board.id, statusGroup: 'DONE' },
    });
    await prisma.card.update({ where: { id: blocker.id }, data: { listId: done.id } });
    await post(pr('closed', true), 'whsec_12345678');
    assert.equal(
      (await prisma.card.findUniqueOrThrow({ where: { id: card.id }, include: { list: true } }))
        .list.statusGroup,
      'DONE',
    );
    const push = await post(
      {
        ref: 'refs/heads/main',
        repository: { full_name: 'octo/alpha' },
        commits: [
          {
            id: 'f'.repeat(40),
            message: 'CARD-002 push',
            url: 'https://x/c',
            author: { username: 'dev' },
          },
        ],
      },
      'whsec_12345678',
      'push',
    );
    assert.equal(push.status, 200);
    assert.equal(await prisma.cardGitActivity.count({ where: { cardId: blocker.id } }), 1);

    // Internal APIs
    const internal = (path: string, key = 'internal-test-key-123') =>
      fetch(`${baseUrl}/internal/boards/${board.id}/github/${path}`, {
        headers: { 'x-internal-service-key': key },
      });
    assert.equal((await internal('repos', 'bad')).status, 401);
    const repos = (await (await internal('repos')).json()) as {
      repos: Array<{ repository: string; is_active: boolean }>;
    };
    assert.equal(repos.repos.length, 2);
    const act = (await (await internal('activity?repo=octo/alpha&limit=5')).json()) as {
      items: unknown[];
    };
    assert.ok(act.items.length >= 2);
    assert.equal((await internal('file?repo=octo/alpha')).status, 400);

    // Disconnect one repo
    const del = await fetch(`${baseUrl}/boards/${board.id}/github/connections/${first.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(del.status, 200);
    assert.equal(await prisma.gitHubConnection.count({ where: { boardId: board.id } }), 1);
  });
});
