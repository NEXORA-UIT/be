import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';

import { prisma } from '../../src/infrastructure/database/prisma.js';
import { redis } from '../../src/infrastructure/redis/client.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { hashToken } from '../../src/modules/auth/utils/token.util.js';

const redirectUri = 'http://localhost:5173/oauth/callback/github';
const oauthKeys = new Set<string>();
const createdUserIds = new Set<string>();
let server: Server;
let baseUrl: string;

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

before(async () => {
  process.env.GITHUB_CLIENT_ID = 'github-client-id';
  process.env.GITHUB_CLIENT_SECRET = 'github-client-secret';
  process.env.GITHUB_REDIRECT_URI = redirectUri;
  process.env.OAUTH_STATE_TTL_SECONDS = '600';

  const { app } = await import('../../src/app.js');
  if (!redis.isOpen) await redis.connect();
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (oauthKeys.size > 0) await redis.del([...oauthKeys]);
  if (createdUserIds.size > 0) {
    await prisma.user.deleteMany({ where: { id: { in: [...createdUserIds] } } });
  }
  if (redis.isOpen) await redis.close();
  await prisma.$disconnect();
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('WS-1 GitHub OAuth & Avatar HTTP integration', () => {
  it('starts GitHub login OAuth without secrets and rejects external returnTo', async () => {
    const startRes = await fetch(`${baseUrl}/api/v1/auth/oauth/github/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'login', returnTo: '/boards' }),
    });
    const startBody = await startRes.json();

    assert.equal(startRes.status, 200);
    assert.equal(startBody.success, true);
    const authUrl = new URL(startBody.data.authorizationUrl);
    assert.equal(authUrl.searchParams.get('scope'), 'read:user user:email');
    assert.equal(JSON.stringify(startBody).includes('github-client-secret'), false);
    oauthKeys.add(`oauth-login:${hashToken(startBody.data.loginToken)}`);

    const badPostRes = await fetch(`${baseUrl}/api/v1/auth/oauth/github/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'login', returnTo: 'https://evil.example' }),
    });
    assert.equal(badPostRes.status, 400);

    const badGetRes = await fetch(
      `${baseUrl}/api/v1/auth/oauth/github/start?mode=login&returnTo=//evil.example`,
    );
    assert.equal(badGetRes.status, 400);
  });

  it('requires authentication for connect_repo mode', async () => {
    const res = await fetch(`${baseUrl}/api/v1/auth/oauth/github/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'connect_repo' }),
    });
    assert.equal(res.status, 401);
  });

  it('uploads an avatar and serves it with image/png Content-Type', async () => {
    const user = await prisma.user.create({
      data: {
        email: `ws1-avatar-${randomUUID()}@auth.test`,
        fullName: 'Avatar Tester',
      },
    });
    createdUserIds.add(user.id);
    const { accessToken } = await issueTokens(user.id);

    const form = new FormData();
    form.append('avatar', new Blob([TINY_PNG], { type: 'image/png' }), 'avatar.png');

    const uploadRes = await fetch(`${baseUrl}/api/v1/auth/me/avatar`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}` },
      body: form,
    });
    const uploadBody = await uploadRes.json();

    assert.equal(uploadRes.status, 200);
    assert.match(uploadBody.data.avatarUrl, /^\/api\/v1\/auth\/avatars\//);

    const getRes = await fetch(`${baseUrl}${uploadBody.data.avatarUrl}`);
    assert.equal(getRes.status, 200);
    assert.match(getRes.headers.get('content-type') ?? '', /^image\/png/);
    const bytes = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(bytes, TINY_PNG);
  });
});
