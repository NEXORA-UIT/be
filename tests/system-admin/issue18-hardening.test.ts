import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http, { type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { SystemRole, UserStatus } from '@prisma/client';
import { WebSocket as WsClient } from 'ws';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import {
  closeRealtimeWebSocket,
  initRealtimeWebSocket,
} from '../../src/infrastructure/websocket/websocket.server.js';
import type { Response as ExpressResponse } from 'express';
import { app, parseAllowedOrigins } from '../../src/app.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { redis } from '../../src/infrastructure/redis/client.js';
import {
  estimateLlmCostUsd,
  streamAgentChat,
} from '../../src/modules/ai/services/ai-agent.service.js';
import { scanOutputWithFirewall } from '../../src/modules/ai/utils/prompt-firewall.util.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import {
  enforcePanicRevokeRateLimit,
  resetPanicRevokeRateLimitMemory,
} from '../../src/modules/system-admin/routes/index.js';
import {
  panicRevokeAllTokens,
  setAiKillSwitch,
  updateAdminUserStatus,
  updateWorkspaceFreeze,
} from '../../src/modules/system-admin/services/system-admin.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

function createFakeSseResponse() {
  const chunks: string[] = [];
  const listeners = new Map<string, Array<() => void>>();
  let ended = false;
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    end() {
      ended = true;
    },
    get writableEnded() {
      return ended;
    },
    on(event: string, cb: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return this;
    },
  };
  return {
    res: res as unknown as ExpressResponse,
    getEvents() {
      const raw = chunks.join('');
      return raw
        .split('\n\n')
        .filter(Boolean)
        .map((frame) => {
          let event = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) data = line.slice(5).trim();
          }
          try {
            return { event, data: JSON.parse(data) };
          } catch {
            return { event, data };
          }
        });
    },
  };
}

describe('Issue #18 Hardening, Audit Logs, DLP Attribution, Pricing & SSE Commit Safety', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const auditActorIds: string[] = [];
  const incidentIds: string[] = [];
  let server: Server;
  let baseUrl: string;

  before(async () => {
    server = http.createServer(app);
    server.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (incidentIds.length > 0) {
      await prisma.securityIncident.deleteMany({ where: { id: { in: incidentIds } } });
    }
    if (auditActorIds.length > 0) {
      await prisma.systemAuditLog.deleteMany({ where: { actorUserId: { in: auditActorIds } } });
    }
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    // Reset kill-switch to enabled so subsequent tests are unaffected
    await prisma.systemSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', isAiDisabled: false, maintenanceMessage: null },
      update: { isAiDisabled: false, maintenanceMessage: null },
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  it('serves GET /health and GET /api/v1/health with helmet security headers and CORS allowlist', async () => {
    const res1 = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res1.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res1.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    const body1 = (await res1.json()) as { status: string; service: string; timestamp: string };
    assert.equal(body1.status, 'ok');
    assert.equal(body1.service, 'nexora-api');
    assert.ok(Date.parse(body1.timestamp) > 0);

    const res2 = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'https://evil-untrusted-origin.example' },
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('access-control-allow-origin'), null);
    const body2 = (await res2.json()) as { status: string; service: string };
    assert.equal(body2.status, 'ok');
    assert.equal(body2.service, 'nexora-api');

    // CORS preflight verifies Idempotency-Key, x-file-name-b64, x-file-name & Content-Disposition
    const preflight = await fetch(`${baseUrl}/api/v1/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Idempotency-Key, x-file-name-b64, x-file-name',
      },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = (
      preflight.headers.get('access-control-allow-headers') ?? ''
    ).toLowerCase();
    assert.ok(allowHeaders.includes('idempotency-key'));
    assert.ok(allowHeaders.includes('x-file-name-b64'));
    assert.ok(allowHeaders.includes('x-file-name'));
    assert.ok(
      (preflight.headers.get('access-control-expose-headers') ?? '')
        .toLowerCase()
        .includes('content-disposition'),
    );

    // Wildcard '*' must be rejected when credentials: true is active, and prod has no localhost fallback
    assert.throws(() => parseAllowedOrigins('*', 'development'), /wildcard/i);
    assert.deepEqual(parseAllowedOrigins('', 'production'), []);
    assert.deepEqual(parseAllowedOrigins('https://app.nexora.vn/', 'production'), [
      'https://app.nexora.vn',
    ]);
  });

  it('enforces panic-revoke rate limiter atomically via live Redis Lua script and falls back to in-memory TTL map', async () => {
    // 1. Live Redis atomic Lua script test (verifies INCR + EXPIRE TTL > 0 and 429 on 6th call)
    const wasOpen = redis.isOpen;
    if (!wasOpen) await redis.connect();
    const adminA = `admin-live-redis-${randomUUID()}`;
    const redisKey = `nexora:ratelimit:panic-revoke:${adminA}`;
    try {
      for (let i = 0; i < 5; i++) {
        await enforcePanicRevokeRateLimit(adminA, redis);
      }
      const ttl = await redis.ttl(redisKey);
      assert.ok(ttl > 0 && ttl <= 60, `Expected positive Redis TTL <= 60s, got ${ttl}`);
      await assert.rejects(
        () => enforcePanicRevokeRateLimit(adminA, redis),
        (err: unknown) => (err as { status?: number; code?: string }).status === 429,
      );
    } finally {
      await redis.del(redisKey);
      if (!wasOpen && redis.isOpen) await redis.quit();
    }

    // 2. Fallback to in-memory TTL map when Redis is unavailable
    resetPanicRevokeRateLimitMemory();
    const unavailableRedis = {
      isReady: false,
      async eval() {
        throw new Error('Redis down');
      },
    };
    const adminB = `admin-mem-${randomUUID()}`;
    for (let i = 0; i < 5; i++) {
      await enforcePanicRevokeRateLimit(adminB, unavailableRedis);
    }
    await assert.rejects(
      () => enforcePanicRevokeRateLimit(adminB, unavailableRedis),
      (err: unknown) => (err as { status?: number; code?: string }).status === 429,
    );
    resetPanicRevokeRateLimitMemory();
  });

  it('writes SystemAuditLog records for all 4 critical System Admin actions', async () => {
    const admin = await prisma.user.create({
      data: {
        email: `sysadmin-${randomUUID()}@issue18.test`,
        fullName: 'Audit Admin',
        systemRole: SystemRole.SYSTEM_ADMIN,
      },
    });
    const targetUser = await prisma.user.create({
      data: {
        email: `target-${randomUUID()}@issue18.test`,
        fullName: 'Target User',
      },
    });
    userIds.push(admin.id, targetUser.id);
    auditActorIds.push(admin.id);

    const ws = await createWorkspace(targetUser.id, { name: 'Issue18 Audit WS' });
    workspaceIds.push(ws.id);

    await setAiKillSwitch(admin.id, { isAiDisabled: true, maintenanceMessage: 'Audit drill' });
    await setAiKillSwitch(admin.id, { isAiDisabled: false, maintenanceMessage: null });
    await updateAdminUserStatus(admin.id, targetUser.id, UserStatus.LOCKED);
    await updateWorkspaceFreeze(ws.id, true, admin.id);
    await panicRevokeAllTokens(admin.id, { revokeSessions: false });

    const logs = await prisma.systemAuditLog.findMany({
      where: { actorUserId: admin.id },
      orderBy: { createdAt: 'asc' },
    });
    const actions = new Set(logs.map((l) => l.action));
    assert.ok(actions.has('AI_KILL_SWITCH_ENABLED'), 'Expected AI_KILL_SWITCH_ENABLED audit log');
    assert.ok(actions.has('AI_KILL_SWITCH_DISABLED'), 'Expected AI_KILL_SWITCH_DISABLED audit log');
    assert.ok(actions.has('USER_LOCKED'), 'Expected USER_LOCKED audit log');
    assert.ok(actions.has('WORKSPACE_FROZEN'), 'Expected WORKSPACE_FROZEN audit log');
    assert.ok(actions.has('PANIC_REVOKE_ALL_TOKENS'), 'Expected PANIC_REVOKE_ALL_TOKENS audit log');
  });

  it('records userId, workspaceId, and boardId attribution on scanOutputWithFirewall CANARY_LEAK and OUTPUT_DLP', async () => {
    const prevUrl = process.env.PROMPT_FIREWALL_URL;
    const actor = await prisma.user.create({
      data: { email: `dlp-attr-${randomUUID()}@issue18.test`, fullName: 'DLP Attr' },
    });
    userIds.push(actor.id);
    const ws = await createWorkspace(actor.id, { name: 'DLP Attr WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(actor.id, ws.id, { name: 'DLP Attr Board' });

    try {
      process.env.PROMPT_FIREWALL_URL = 'http://firewall.local';

      // 1. CANARY_LEAK
      const canaryResult = await scanOutputWithFirewall(
        'leaked canary',
        async () =>
          new Response(
            JSON.stringify({
              redacted_text: '[REDACTED]',
              alertTriggered: true,
              canary_leaked: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        { userId: actor.id, workspaceId: ws.id, boardId: board.id },
      );
      assert.equal(canaryResult.canaryLeaked, true);

      // 2. OUTPUT_DLP
      const dlpResult = await scanOutputWithFirewall(
        'leaked secret',
        async () =>
          new Response(
            JSON.stringify({
              redacted_text: '[REDACTED]',
              alertTriggered: true,
              canary_leaked: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        { userId: actor.id, workspaceId: ws.id, boardId: board.id },
      );
      assert.equal(dlpResult.alertTriggered, true);

      // Allow fire-and-forget recordSecurityIncident promises to settle
      await new Promise((r) => setTimeout(r, 150));

      const incidents = await prisma.securityIncident.findMany({
        where: { userId: actor.id, workspaceId: ws.id, boardId: board.id },
      });
      for (const inc of incidents) incidentIds.push(inc.id);

      const types = new Set(incidents.map((i) => i.incidentType));
      assert.ok(types.has('CANARY_LEAK'), 'Expected CANARY_LEAK incident with full context');
      assert.ok(types.has('OUTPUT_DLP'), 'Expected OUTPUT_DLP incident with full context');
    } finally {
      if (prevUrl === undefined) delete process.env.PROMPT_FIREWALL_URL;
      else process.env.PROMPT_FIREWALL_URL = prevUrl;
    }
  });

  it('calculates OpenAI/DeepSeek/Gemini pricing accurately and returns 0 for unknown OpenAI models', () => {
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4.1', 1_000_000, 1_000_000), 10);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4.1-mini', 1_000_000, 1_000_000), 2);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4.1-nano', 1_000_000, 1_000_000), 0.5);
    assert.equal(estimateLlmCostUsd('openai', 'o1', 1_000_000, 1_000_000), 75);
    assert.equal(estimateLlmCostUsd('openai', 'o1-mini', 1_000_000, 1_000_000), 5.5);
    assert.equal(estimateLlmCostUsd('openai', 'o1-pro', 1_000_000, 1_000_000), 750);
    assert.equal(estimateLlmCostUsd('openai', 'o3', 1_000_000, 1_000_000), 10);
    assert.equal(estimateLlmCostUsd('openai', 'o3-pro', 1_000_000, 1_000_000), 100);
    assert.equal(estimateLlmCostUsd('openai', 'o4-mini', 1_000_000, 1_000_000), 5.5);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4o', 1_000_000, 1_000_000), 12.5);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4o-mini', 1_000_000, 1_000_000), 0.75);
    // Gemini thoughts_tokens are billed as output tokens
    assert.equal(
      estimateLlmCostUsd('gemini', 'gemini-2.5-flash', 1_000_000, 500_000, 500_000),
      0.75,
    );
    // Unknown OpenAI model must return 0 (not fabricate gpt-4o pricing)
    assert.equal(estimateLlmCostUsd('openai', 'gpt-99-unknown-preview', 1_000_000, 1_000_000), 0);
    assert.equal(estimateLlmCostUsd('anthropic', 'claude-3-7', 1_000_000, 1_000_000), 0);
  });

  it('emits SSE error (and never done) when prisma.$transaction fails, and emits done with real usage on success', async () => {
    const prevKey = process.env.AI_SERVICE_API_KEY;
    const prevUrl = process.env.AI_SERVICE_URL;
    const actor = await prisma.user.create({
      data: { email: `sse-tx-${randomUUID()}@issue18.test`, fullName: 'SSE Tx User' },
    });
    userIds.push(actor.id);
    const ws = await createWorkspace(actor.id, { name: 'SSE Tx WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(actor.id, ws.id, { name: 'SSE Tx Board' });

    const makeStreamFetch = (doneObj: Record<string, unknown>): typeof fetch => {
      return async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(`event: delta\ndata: ${JSON.stringify({ text: 'Hello world' })}\n\n`),
            );
            controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify(doneObj)}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      };
    };

    try {
      process.env.AI_SERVICE_API_KEY = 'test-ai-key';
      process.env.AI_SERVICE_URL = 'http://ai-mock.local';

      // 1. Simulate DB transaction failure -> must emit `error`, NEVER `done`
      const origTx = prisma.$transaction.bind(prisma);
      (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction =
        (async () => {
          throw new Error('Simulated DB commit failure');
        }) as unknown as typeof prisma.$transaction;

      const failRes = createFakeSseResponse();
      try {
        await streamAgentChat(
          actor.id,
          board.id,
          { question: 'Will this commit?' },
          failRes.res,
          makeStreamFetch({ answer: 'Hello world' }),
        );
      } finally {
        (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction = origTx;
      }

      const failEvents = failRes.getEvents();
      const errEvent = failEvents.find((e) => e.event === 'error');
      assert.ok(errEvent, 'Expected SSE error event on DB transaction failure');
      assert.equal(
        String((errEvent.data as { detail?: string }).detail ?? '').includes('Simulated DB commit'),
        false,
        'SSE error detail must not leak raw internal DB error message',
      );
      assert.equal(
        failEvents.some((e) => e.event === 'done' || e.event === 'delta'),
        false,
        'Must NOT emit SSE delta or done when DB transaction fails',
      );

      // 2. Normal commit with real usage (including thoughts_tokens) -> emits `done` after commit & persists isEstimated=false
      const okRes = createFakeSseResponse();
      await streamAgentChat(
        actor.id,
        board.id,
        { question: 'Give me real usage' },
        okRes.res,
        makeStreamFetch({
          answer: 'Hello world',
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          usage: {
            prompt_tokens: 500,
            completion_tokens: 250,
            thoughts_tokens: 100,
            total_tokens: 750, // intentionally below prompt+completion+thoughts to verify floor
            is_estimated: false,
          },
        }),
      );

      const okEvents = okRes.getEvents();
      const doneEvent = okEvents.find((e) => e.event === 'done');
      assert.ok(doneEvent, 'Expected SSE done event after DB commit');
      const doneData = doneEvent.data as {
        conversationId?: string;
        usage?: {
          prompt_tokens: number;
          completion_tokens: number;
          thoughts_tokens?: number;
          total_tokens: number;
          is_estimated: boolean;
        };
      };
      assert.ok(doneData.conversationId);
      assert.equal(doneData.usage?.prompt_tokens, 500);
      assert.equal(doneData.usage?.completion_tokens, 250);
      assert.equal(doneData.usage?.thoughts_tokens, 100);
      assert.equal(doneData.usage?.total_tokens, 850);
      assert.equal(doneData.usage?.is_estimated, false);

      const usageRow = await prisma.aiUsageLog.findFirst({
        where: { boardId: board.id, userId: actor.id },
        orderBy: { createdAt: 'desc' },
      });
      assert.ok(usageRow);
      assert.equal(usageRow.isEstimated, false);
      assert.equal(usageRow.promptTokens, 500);
      assert.equal(usageRow.completionTokens, 250);
      assert.equal(
        usageRow.estimatedCostUsd,
        estimateLlmCostUsd('gemini', 'gemini-2.5-flash', 500, 250, 100),
      );
    } finally {
      if (prevKey === undefined) delete process.env.AI_SERVICE_API_KEY;
      else process.env.AI_SERVICE_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.AI_SERVICE_URL;
      else process.env.AI_SERVICE_URL = prevUrl;
    }
  });

  it('panic-revoke returns HTTP 400 for invalid body BEFORE consuming the rate limiter', async () => {
    const admin = await prisma.user.create({
      data: {
        email: `sysadmin-400-${randomUUID()}@issue18.test`,
        fullName: 'Panic 400 Admin',
        systemRole: SystemRole.SYSTEM_ADMIN,
      },
    });
    userIds.push(admin.id);
    auditActorIds.push(admin.id);
    const { accessToken } = await issueTokens(admin.id);
    const redisKey = `nexora:ratelimit:panic-revoke:${admin.id}`;
    const wasOpen = redis.isOpen;
    if (!wasOpen) await redis.connect();
    try {
      resetPanicRevokeRateLimitMemory();
      await redis.del(redisKey);

      for (let i = 0; i < 8; i += 1) {
        const res = await fetch(`${baseUrl}/api/v1/system-admin/security/panic-revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'nope' }),
        });
        assert.equal(res.status, 400, `attempt ${i + 1} must be 400, not 429`);
      }
      assert.equal(await redis.get(redisKey), null, 'invalid requests must not touch the limiter');
    } finally {
      try {
        await redis.del(redisKey);
      } finally {
        if (!wasOpen && redis.isOpen) await redis.quit();
      }
    }
  });

  it('closeRealtimeWebSocket terminates half-open WS clients within the grace window', async () => {
    const user = await prisma.user.create({
      data: { email: `ws-shutdown-${randomUUID()}@issue18.test`, fullName: 'WS Shutdown' },
    });
    userIds.push(user.id);
    const { accessToken } = await issueTokens(user.id);
    const wsHttp = http.createServer();
    wsHttp.listen(0);
    await new Promise<void>((resolve) => wsHttp.once('listening', resolve));
    const addr = wsHttp.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    initRealtimeWebSocket(wsHttp);

    const client = new WsClient(`ws://127.0.0.1:${addr.port}/realtime?token=${accessToken}`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    // Half-open: stop reading so the server's close frame is never answered.
    (client as unknown as { _socket: { pause: () => void } })._socket.pause();
    const serverClosed = new Promise<void>((resolve) => wsHttp.once('close', () => resolve()));

    const started = Date.now();
    await closeRealtimeWebSocket(300);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3_000, `shutdown took ${elapsed}ms; half-open socket must be terminated`);

    client.terminate();
    wsHttp.close();
    wsHttp.closeAllConnections();
    await serverClosed;
  });
});
