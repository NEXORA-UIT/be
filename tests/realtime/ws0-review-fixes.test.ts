import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http, { type Server } from 'node:http';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { AiActionType, GitActivityType, OAuthProvider } from '@prisma/client';
import { SignJWT } from 'jose';
import WebSocket from 'ws';
import { app } from '../../src/app.js';
import { authConfig } from '../../src/config/auth.config.js';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import {
  disconnectRealtimeBoard,
  disconnectRealtimeSession,
  emitBoardChange,
} from '../../src/infrastructure/realtime/events.js';
import { connectionRegistry } from '../../src/infrastructure/websocket/connection.registry.js';
import {
  closeRealtimeWebSocket,
  initRealtimeWebSocket,
} from '../../src/infrastructure/websocket/websocket.server.js';
import { issueTokens } from '../../src/modules/auth/services/token.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

describe('WS-0 Review Fixes Verification', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let server: Server;
  let wsPort: number;

  before(async () => {
    server = http.createServer(app);
    initRealtimeWebSocket(server);
    server.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind port');
    wsPort = address.port;
  });

  after(async () => {
    await closeRealtimeWebSocket();
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  async function createActor(name: string) {
    const user = await prisma.user.create({
      data: { email: `${name}-${randomUUID()}@ws0-fix.test`, fullName: name },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    return { user, ...tokens };
  }

  it('rejects malformed upgrade URL (GET //[) with 400 without crashing process', async () => {
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const client = net.connect({ port: wsPort, host: '127.0.0.1' }, () => {
        client.write(
          'GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        );
      });
      let data = '';
      client.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      client.on('end', () => resolve(data));
      client.on('close', () => resolve(data));
      client.on('error', reject);
    });

    assert.match(rawResponse, /^HTTP\/1\.1 400 Bad Request/);
    assert.match(rawResponse, /INVALID_URL/);

    const actor = await createActor('after-malformed');
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/realtime?token=${actor.accessToken}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.close();
  });

  it('tracks real JWT accessExpiresAt instead of fixed 15m window', async () => {
    const user = await prisma.user.create({
      data: { email: `short-${randomUUID()}@ws0-fix.test`, fullName: 'Short TTL' },
    });
    userIds.push(user.id);

    const refreshRow = await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const shortJwt = await new SignJWT({ userId: user.id, refreshTokenId: refreshRow.id })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('3s')
      .sign(authConfig.accessSecret);

    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/realtime?token=${shortJwt}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const entry = connectionRegistry
      .getAllEntries()
      .find(([, meta]) => meta.refreshTokenId === refreshRow.id);
    assert.ok(entry, 'Expected connection entry in registry');
    assert.ok(
      entry[1].tokenExpiresAt <= Date.now() + 5_000,
      `Expected tokenExpiresAt near JWT exp, got ${entry[1].tokenExpiresAt}`,
    );

    const closePromise = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Timed out waiting for socket close on JWT expiry'));
      }, 6_000);
      ws.once('close', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });
    const closeCode = await closePromise;
    assert.equal(closeCode, 4401);
  });

  it('broadcasts BOARD_CHANGED via emitBoardChange and closes native WS on revocation', async () => {
    const actor = await createActor('ws-gateway');
    const ws = await createWorkspace(actor.user.id, { name: 'WS0 Fix WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(actor.user.id, ws.id, { name: 'WS0 Fix Board' });

    const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/realtime?token=${actor.accessToken}`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });

    const joined = new Promise<void>((resolve) => {
      socket.once('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { event: string };
        if (msg.event === 'JOINED_BOARD') resolve();
      });
    });
    socket.send(JSON.stringify({ action: 'JOIN_BOARD', boardId: board.id }));
    await joined;

    const boardChanged = new Promise<{ event: string; boardId: string }>((resolve) => {
      socket.once('message', (raw) => {
        resolve(JSON.parse(raw.toString()) as { event: string; boardId: string });
      });
    });
    await emitBoardChange(board.id, 'CARD_CREATED');
    const eventMsg = await boardChanged;
    assert.equal(eventMsg.event, 'BOARD_CHANGED');
    assert.equal(eventMsg.boardId, board.id);

    const closed = new Promise<number>((resolve) => {
      socket.once('close', (code) => resolve(code));
    });
    await disconnectRealtimeBoard(board.id);
    assert.equal(await closed, 4403);

    const socket2 = new WebSocket(`ws://127.0.0.1:${wsPort}/realtime?token=${actor.accessToken}`);
    await new Promise<void>((resolve, reject) => {
      socket2.once('open', () => resolve());
      socket2.once('error', reject);
    });
    const entry = connectionRegistry
      .getAllEntries()
      .find(([, meta]) => meta.userId === actor.user.id);
    assert.ok(entry);
    const closedBySession = new Promise<number>((resolve) => {
      socket2.once('close', (code) => resolve(code));
    });
    await disconnectRealtimeSession(entry[1].refreshTokenId);
    assert.equal(await closedBySession, 4401);
  });

  it('persists all 7 AiActionType values, editedPayload, BoardMembership, and OAuthAccount contract fields', async () => {
    const actor = await createActor('schema-contract');
    const ws = await createWorkspace(actor.user.id, { name: 'Schema Contract WS' });
    workspaceIds.push(ws.id);
    const board = await createBoard(actor.user.id, ws.id, { name: 'Schema Contract Board' });

    const membership = await prisma.boardMembership.update({
      where: { boardId_userId: { boardId: board.id, userId: actor.user.id } },
      data: {
        specialty: 'Backend',
        skills: ['TypeScript', 'PostgreSQL'],
        maxActiveCards: 7,
        githubUsername: 'jack1e2401',
      },
    });
    assert.equal(membership.specialty, 'Backend');
    assert.deepEqual(membership.skills, ['TypeScript', 'PostgreSQL']);
    assert.equal(membership.maxActiveCards, 7);
    assert.equal(membership.githubUsername, 'jack1e2401');

    const oauth = await prisma.oAuthAccount.create({
      data: {
        userId: actor.user.id,
        provider: OAuthProvider.GITHUB,
        providerAccountId: `gh-${randomUUID()}`,
        providerUsername: 'jack1e2401',
        accessTokenEncrypted: 'iv:tag:cipher',
        scopes: 'repo admin:repo_hook',
      },
    });
    assert.equal(oauth.accessTokenEncrypted, 'iv:tag:cipher');
    assert.equal(oauth.scopes, 'repo admin:repo_hook');

    const allActions: AiActionType[] = [
      AiActionType.CREATE_CARD,
      AiActionType.CREATE_CARDS_BATCH,
      AiActionType.BREAKDOWN_CARD_TASKS,
      AiActionType.RESCHEDULE_CARD,
      AiActionType.REASSIGN_CARD,
      AiActionType.MOVE_CARD,
      AiActionType.LINK_DEPENDENCIES,
    ];

    for (const actionType of allActions) {
      const proposal = await prisma.aiProposal.create({
        data: {
          boardId: board.id,
          requestedBy: actor.user.id,
          actionType,
          summary: `Test ${actionType}`,
          payloadJson: { actionType },
          editedPayload: { adjusted: true },
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      assert.equal(proposal.actionType, actionType);
      assert.deepEqual(proposal.editedPayload, { adjusted: true });
    }

    const list = await prisma.list.create({
      data: { boardId: board.id, name: 'Todo', position: 0 },
    });
    const card = await prisma.card.create({
      data: { boardId: board.id, listId: list.id, cardKey: 'NEX-1', title: 'Linked Card' },
    });
    const connection = await prisma.gitHubConnection.create({
      data: {
        boardId: board.id,
        connectedBy: actor.user.id,
        repoOwner: 'NEXORA-UIT',
        repoName: 'be',
        repoFullName: `NEXORA-UIT/be-${randomUUID()}`,
      },
    });

    const boardOnlyActivity = await prisma.cardGitActivity.create({
      data: {
        connectionId: connection.id,
        cardId: null,
        activityType: GitActivityType.COMMIT,
        externalId: `sha-board-${randomUUID()}`,
        title: 'chore: release prep',
        url: 'https://github.com/NEXORA-UIT/be/commit/123',
        occurredAt: new Date(),
      },
    });
    const cardLinkedActivity = await prisma.cardGitActivity.create({
      data: {
        connectionId: connection.id,
        cardId: card.id,
        activityType: GitActivityType.PULL_REQUEST,
        externalId: `pr-${randomUUID()}`,
        title: 'NEX-1: implement feature',
        url: 'https://github.com/NEXORA-UIT/be/pull/1',
        occurredAt: new Date(),
      },
    });

    assert.equal(boardOnlyActivity.cardId, null);
    assert.equal(cardLinkedActivity.cardId, card.id);

    const boardActivities = await prisma.cardGitActivity.findMany({
      where: { connection: { boardId: board.id } },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(boardActivities.length, 2);
  });

  it('closes joined socket automatically at exact JWT expiry without waiting for heartbeat', async () => {
    const actor = await createActor('exact-expiry');
    const wsWorkspace = await createWorkspace(actor.user.id, { name: 'Exact Expiry WS' });
    workspaceIds.push(wsWorkspace.id);
    const board = await createBoard(actor.user.id, wsWorkspace.id, { name: 'Exact Expiry Board' });

    const refreshRow = await prisma.refreshToken.create({
      data: {
        userId: actor.user.id,
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const shortJwt = await new SignJWT({ userId: actor.user.id, refreshTokenId: refreshRow.id })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('5s')
      .sign(authConfig.accessSecret);

    const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/realtime?token=${shortJwt}`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });

    const receivedAfterExpiry: string[] = [];
    let isJoined = false;
    const onPostJoinMessage = (raw: WebSocket.RawData) => {
      if (isJoined) {
        receivedAfterExpiry.push(raw.toString());
      }
    };
    socket.on('message', onPostJoinMessage);

    const joined = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for JOINED_BOARD'));
      }, 5_000);
      const onMessage = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString()) as { event: string };
        if (msg.event === 'JOINED_BOARD') {
          isJoined = true;
          cleanup();
          resolve();
        }
      };
      const onClose = (code: number) => {
        cleanup();
        reject(new Error(`Socket closed (${code}) before JOINED_BOARD`));
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        clearTimeout(timeout);
        socket.off('message', onMessage);
        socket.off('close', onClose);
        socket.off('error', onError);
      };

      socket.on('message', onMessage);
      socket.once('close', onClose);
      socket.once('error', onError);
    });
    socket.send(JSON.stringify({ action: 'JOIN_BOARD', boardId: board.id }));
    await joined;

    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for exact JWT expiry close'));
      }, 10_000);
      const onClose = (code: number) => {
        cleanup();
        resolve(code);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        clearTimeout(timeout);
        socket.off('close', onClose);
        socket.off('error', onError);
      };
      socket.once('close', onClose);
      socket.once('error', onError);
    });
    assert.equal(await closed, 4401);

    await emitBoardChange(board.id, 'CARD_UPDATED');
    await new Promise((resolve) => setTimeout(resolve, 30));
    socket.off('message', onPostJoinMessage);
    assert.equal(receivedAfterExpiry.length, 0);
  });
});

describe('WS-0 JOIN/LEAVE Race Guard', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  let raceServer: Server;
  let racePort: number;
  let releaseJoinCheck: (() => void) | null = null;
  let joinCheckStarted: (() => void) | null = null;

  before(async () => {
    raceServer = http.createServer(app);
    initRealtimeWebSocket(raceServer, {
      checkBoardAccess: async () => {
        joinCheckStarted?.();
        await new Promise<void>((resolve) => {
          releaseJoinCheck = resolve;
        });
      },
    });
    raceServer.listen(0);
    await new Promise<void>((resolve) => raceServer.once('listening', resolve));
    const address = raceServer.address();
    if (!address || typeof address === 'string') throw new Error('Race server did not bind port');
    racePort = address.port;
  });

  after(async () => {
    await closeRealtimeWebSocket();
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await new Promise<void>((resolve) => raceServer.close(() => resolve()));
    await prisma.$disconnect();
  });

  it('ignores stale JOIN_BOARD completion when LEAVE_BOARD arrived while awaiting DB', async () => {
    const user = await prisma.user.create({
      data: { email: `race-${randomUUID()}@ws0-fix.test`, fullName: 'Race User' },
    });
    userIds.push(user.id);
    const tokens = await issueTokens(user.id);
    const wsWorkspace = await createWorkspace(user.id, { name: 'Race WS' });
    workspaceIds.push(wsWorkspace.id);
    const board = await createBoard(user.id, wsWorkspace.id, { name: 'Race Board' });

    const socket = new WebSocket(`ws://127.0.0.1:${racePort}/realtime?token=${tokens.accessToken}`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });

    const startedPromise = new Promise<void>((resolve) => {
      joinCheckStarted = resolve;
    });
    const events: string[] = [];
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { event: string };
      events.push(msg.event);
    });

    socket.send(JSON.stringify({ action: 'JOIN_BOARD', boardId: board.id }));
    await startedPromise;

    socket.send(JSON.stringify({ action: 'LEAVE_BOARD', boardId: board.id }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(events.includes('LEFT_BOARD'));

    releaseJoinCheck?.();
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(connectionRegistry.getSocketsInBoard(board.id).length, 0);
    assert.ok(!events.includes('JOINED_BOARD'));

    await emitBoardChange(board.id, 'CARD_CREATED');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(!events.includes('BOARD_CHANGED'));

    socket.close();
  });
});
