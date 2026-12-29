import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http, { type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import bcrypt from 'bcrypt';
import type { Response as ExpressResponse } from 'express';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import { app } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { redis } from '../../src/infrastructure/redis/client.js';
import {
  emitAiProposalUpdated,
  type AiProposalUpdatedPayload,
} from '../../src/infrastructure/realtime/events.js';
import { attachSocketServer } from '../../src/infrastructure/realtime/socket.server.js';
import {
  REFRESH_TOKEN_COOKIE_NAME,
  setRefreshTokenCookie,
} from '../../src/modules/auth/controllers/auth.controller.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';

describe('Issue #20 HttpOnly Refresh Cookies & 2-Instance Redis Pub/Sub Socket.IO', () => {
  const userIds: string[] = [];

  before(async () => {
    if (!redis.isOpen) {
      await redis.connect();
    }
  });

  after(async () => {
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (redis.isOpen) {
      await redis.quit();
    }
    await prisma.$disconnect();
  });

  it('sets HttpOnly/SameSite=Lax (and Secure in production) refresh cookie on login, refreshes via cookie, and clears on logout', async () => {
    // 1. Unit check Secure flag in production vs non-production
    const prevEnv = process.env.NODE_ENV;
    const cookieCalls: Array<{ name: string; value: string; options: Record<string, unknown> }> =
      [];
    const fakeRes = {
      cookie(name: string, value: string, options: Record<string, unknown>) {
        cookieCalls.push({ name, value, options });
      },
    } as unknown as ExpressResponse;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.COOKIE_SECURE;
      setRefreshTokenCookie(fakeRes, 'prod-refresh-token');
      assert.equal(cookieCalls[0]?.name, REFRESH_TOKEN_COOKIE_NAME);
      assert.equal(cookieCalls[0]?.options.httpOnly, true);
      assert.equal(cookieCalls[0]?.options.sameSite, 'lax');
      assert.equal(cookieCalls[0]?.options.secure, true);

      // Staging HTTPS override via COOKIE_SECURE=true even when NODE_ENV !== 'production'
      process.env.NODE_ENV = 'staging';
      process.env.COOKIE_SECURE = 'true';
      setRefreshTokenCookie(fakeRes, 'staging-refresh-token');
      assert.equal(cookieCalls[1]?.options.secure, true);
    } finally {
      process.env.NODE_ENV = prevEnv;
      delete process.env.COOKIE_SECURE;
    }

    // 2. End-to-end HTTP login -> cookie refresh -> logout clears cookie
    const server = http.createServer(app);
    server.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Server failed to bind');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const email = `cookie-auth-${randomUUID()}@issue20.test`;
      const password = 'StrongPassword123!';
      const passwordHash = await bcrypt.hash(password, 10);
      const user = await prisma.user.create({
        data: { email, fullName: 'Cookie Tester', passwordHash },
      });
      userIds.push(user.id);

      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(loginRes.status, 200);
      const setCookieHeader = loginRes.headers.get('set-cookie') ?? '';
      assert.ok(
        setCookieHeader.includes(`${REFRESH_TOKEN_COOKIE_NAME}=`),
        'Expected refresh cookie',
      );
      assert.ok(/HttpOnly/i.test(setCookieHeader), 'Expected HttpOnly attribute');
      assert.ok(/SameSite=Lax/i.test(setCookieHeader), 'Expected SameSite=Lax attribute');

      const cookiePair = setCookieHeader.split(';')[0]!;
      // Express 5: cookie-only refresh with NO request body (undefined) must succeed
      const refreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookiePair },
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = (await refreshRes.json()) as { data?: { accessToken?: string } };
      const refreshedCookie = refreshRes.headers.get('set-cookie') ?? '';
      assert.ok(refreshedCookie.includes(`${REFRESH_TOKEN_COOKIE_NAME}=`));

      // Failed refresh with an explicit bad bodyToken must NOT clear a valid HttpOnly cookie
      const badBodyRefreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: refreshedCookie.split(';')[0]! },
        body: JSON.stringify({ refreshToken: 'bad-explicit-body-token' }),
      });
      assert.equal(badBodyRefreshRes.status, 401);
      assert.equal(
        badBodyRefreshRes.headers.get('set-cookie'),
        null,
        'Failed refresh using explicit bodyToken must not clear existing HttpOnly cookie',
      );

      const logoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: refreshedCookie.split(';')[0]!,
          ...(refreshBody.data?.accessToken
            ? { Authorization: `Bearer ${refreshBody.data.accessToken}` }
            : {}),
        },
        body: JSON.stringify({}),
      });
      assert.equal(logoutRes.status, 200);
      const clearCookieHeader = logoutRes.headers.get('set-cookie') ?? '';
      assert.ok(
        clearCookieHeader.includes(`${REFRESH_TOKEN_COOKIE_NAME}=;`) ||
          /Expires=Thu, 01 Jan 1970/i.test(clearCookieHeader),
        'Expected refresh cookie to be cleared on logout',
      );

      // Failed refresh with invalid cookie MUST clear the cookie
      const badRefreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${REFRESH_TOKEN_COOKIE_NAME}=invalid.revoked.token`,
        },
        body: JSON.stringify({}),
      });
      assert.equal(badRefreshRes.status, 401);
      const badClear = badRefreshRes.headers.get('set-cookie') ?? '';
      assert.ok(
        badClear.includes(`${REFRESH_TOKEN_COOKIE_NAME}=;`) ||
          /Expires=Thu, 01 Jan 1970/i.test(badClear),
        'Expected invalid refresh cookie to be cleared on failed refresh',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('delivers emitAiProposalUpdated from BE Instance 1 to a Socket.IO client connected to BE Instance 2 via Redis Pub/Sub', async () => {
    if (!redis.isOpen) {
      await redis.connect();
    }

    const user = await prisma.user.create({
      data: { email: `pubsub-${randomUUID()}@issue20.test`, fullName: 'PubSub User' },
    });
    const bystander = await prisma.user.create({
      data: { email: `bystander-${randomUUID()}@issue20.test`, fullName: 'Bystander User' },
    });
    userIds.push(user.id, bystander.id);
    const [{ accessToken }, { accessToken: bystanderToken }] = await Promise.all([
      issueTokens(user.id),
      issueTokens(bystander.id),
    ]);

    const server1: Server = http.createServer(app);
    const server2: Server = http.createServer(app);
    server1.listen(0);
    server2.listen(0);
    await Promise.all([
      new Promise<void>((resolve) => server1.once('listening', resolve)),
      new Promise<void>((resolve) => server2.once('listening', resolve)),
    ]);

    const addr2 = server2.address();
    if (!addr2 || typeof addr2 === 'string') throw new Error('Server 2 did not bind');

    // Attach Instance 2 first, then Instance 1 so global gateway points to Instance 1
    const socketServer2 = await attachSocketServer(server2);
    const socketServer1 = await attachSocketServer(server1);

    let client2: ClientSocket | undefined;
    let bystanderClient: ClientSocket | undefined;
    try {
      client2 = createSocketClient(`http://127.0.0.1:${addr2.port}`, {
        path: '/realtime/socket.io',
        transports: ['websocket'],
        auth: { token: accessToken },
        extraHeaders: { origin: 'http://localhost:5173' },
      });
      bystanderClient = createSocketClient(`http://127.0.0.1:${addr2.port}`, {
        path: '/realtime/socket.io',
        transports: ['websocket'],
        auth: { token: bystanderToken },
        extraHeaders: { origin: 'http://localhost:5173' },
      });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Client 2 connect timeout')), 5_000);
          client2!.once('connect', () => {
            clearTimeout(timer);
            resolve();
          });
          client2!.once('connect_error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        }),
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Bystander connect timeout')), 5_000);
          bystanderClient!.once('connect', () => {
            clearTimeout(timer);
            resolve();
          });
          bystanderClient!.once('connect_error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        }),
      ]);

      const bystanderReceived: AiProposalUpdatedPayload[] = [];
      bystanderClient.on('ai:proposal:updated', (p: AiProposalUpdatedPayload) => {
        bystanderReceived.push(p);
      });

      const receivedPromise = new Promise<AiProposalUpdatedPayload>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for cross-instance ai:proposal:updated')),
          5_000,
        );
        client2!.once('ai:proposal:updated', (payload: AiProposalUpdatedPayload) => {
          clearTimeout(timer);
          resolve(payload);
        });
      });

      // Emit from Instance 1 (the active registered gateway) -> must cross Redis Pub/Sub to client on Instance 2
      const expected: AiProposalUpdatedPayload = {
        boardId: randomUUID(),
        proposalId: randomUUID(),
        status: 'PENDING',
        actionType: 'CREATE_CARD',
      };
      emitAiProposalUpdated(user.id, expected);

      const received = await receivedPromise;
      assert.deepEqual(received, expected);

      // Negative assertion: bystander user must NOT receive another user's ai:proposal:updated
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        bystanderReceived.length,
        0,
        'Bystander must not receive user-scoped proposal event',
      );

      // Negative assertion: unauthorized board:join returns BOARD_FORBIDDEN
      const joinAck = await new Promise<{ ok: boolean; code?: string }>((resolve) => {
        bystanderClient!.emit(
          'board:join',
          { boardId: randomUUID() },
          (ack: { ok: boolean; code?: string }) => resolve(ack),
        );
      });
      assert.equal(joinAck.ok, false);
      assert.equal(joinAck.code, 'BOARD_FORBIDDEN');

      // Negative assertion: invalid JWT is rejected with AUTH_INVALID
      const badClient = createSocketClient(`http://127.0.0.1:${addr2.port}`, {
        path: '/realtime/socket.io',
        transports: ['websocket'],
        auth: { token: 'invalid.jwt.token' },
        extraHeaders: { origin: 'http://localhost:5173' },
      });
      try {
        const errCode = await new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Expected connect_error')), 5_000);
          badClient.once('connect_error', (err) => {
            clearTimeout(t);
            resolve(err.message);
          });
        });
        assert.equal(errCode, 'AUTH_INVALID');
      } finally {
        badClient.disconnect();
      }
    } finally {
      client2?.disconnect();
      bystanderClient?.disconnect();
      await socketServer1.close();
      await socketServer2.close();
      await Promise.all([
        new Promise<void>((resolve) => server1.close(() => resolve())),
        new Promise<void>((resolve) => server2.close(() => resolve())),
      ]);
    }
  });
});
