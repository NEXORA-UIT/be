import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { authenticate } from '../../modules/auth/services/token.service.js';
import { requireBoardAccess } from '../../shared/authorization/access.service.js';
import { connectionRegistry } from './connection.registry.js';
import type { ClientMessage, ServerAckMessage, ServerErrorMessage } from './websocket.types.js';

const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_MESSAGE_SIZE = 4096;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let wss: WebSocketServer | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function sendError(socket: WebSocket, code: string, message: string): void {
  const errPayload: ServerErrorMessage = {
    event: 'ERROR',
    error: { code, message },
  };
  sendJson(socket, errPayload);
}

function rejectUpgrade(
  socket: Duplex,
  statusCode: number,
  statusText: string,
  code: string,
  message: string,
): void {
  const body = JSON.stringify({ success: false, error: { code, message } });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body,
  );
  socket.destroy();
}

function extractToken(request: IncomingMessage, parsedUrl: URL): string | null {
  const queryToken = parsedUrl.searchParams.get('token');
  if (queryToken && queryToken.trim().length > 0) {
    return queryToken.trim();
  }

  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const headerToken = authHeader.slice(7).trim();
    if (headerToken.length > 0) {
      return headerToken;
    }
  }

  return null;
}

export interface InitRealtimeWebSocketOptions {
  checkBoardAccess?: typeof requireBoardAccess;
}

export function initRealtimeWebSocket(
  server: Server,
  options: InitRealtimeWebSocketOptions = {},
): WebSocketServer {
  if (wss) {
    return wss;
  }

  const checkBoardAccess = options.checkBoardAccess ?? requireBoardAccess;
  wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_SIZE });

  server.on('upgrade', async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '', 'http://localhost');
    } catch {
      rejectUpgrade(
        socket,
        400,
        'Bad Request',
        'INVALID_URL',
        'URL nâng cấp WebSocket không hợp lệ',
      );
      return;
    }

    const pathname = url.pathname;

    if (pathname !== '/realtime' && pathname !== '/api/v1/realtime') {
      return;
    }

    const token = extractToken(request, url);
    if (!token) {
      rejectUpgrade(socket, 401, 'Unauthorized', 'UNAUTHORIZED', 'Thiếu token xác thực');
      return;
    }

    try {
      const authResult = await authenticate(`Bearer ${token}`);
      const tokenExpiresAtMs = authResult.accessExpiresAt * 1000;
      wss!.handleUpgrade(request, socket, head, (ws) => {
        setupWebSocketConnection(
          ws,
          authResult.auth.userId,
          authResult.auth.refreshTokenId,
          tokenExpiresAtMs,
          checkBoardAccess,
        );
      });
    } catch (error: unknown) {
      const err = error as { statusCode?: number; code?: string; message?: string };
      const status = err.statusCode === 403 ? 403 : 401;
      const statusText = status === 403 ? 'Forbidden' : 'Unauthorized';
      const code = err.code ?? (status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED');
      const message =
        err.message ??
        (status === 403 ? 'Tài khoản bị khóa' : 'Token không hợp lệ hoặc đã hết hạn');
      rejectUpgrade(socket, status, statusText, code, message);
    }
  });

  heartbeatTimer = setInterval(() => {
    runHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);

  return wss;
}

function setupWebSocketConnection(
  socket: WebSocket,
  userId: string,
  refreshTokenId: string,
  tokenExpiresAt: number,
  checkBoardAccess: typeof requireBoardAccess,
): void {
  const socketId = randomUUID();
  const boardIntentSeq = new Map<string, number>();

  connectionRegistry.register(socket, {
    socketId,
    userId,
    refreshTokenId,
    tokenExpiresAt,
  });

  const closeExpiredSocket = () => {
    connectionRegistry.unregister(socket);
    try {
      socket.close(4401, 'TOKEN_EXPIRED');
    } catch {
      socket.terminate();
    }
  };

  let expiryTimer: NodeJS.Timeout | null = null;
  if (tokenExpiresAt > 0) {
    const delayMs = Math.max(0, tokenExpiresAt - Date.now());
    expiryTimer = setTimeout(closeExpiredSocket, delayMs);
    expiryTimer.unref?.();
  }

  const clearExpiryTimer = () => {
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  socket.on('pong', () => {
    connectionRegistry.setAlive(socket, true);
  });

  socket.on('message', async (raw: Buffer | string) => {
    let message: ClientMessage;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf-8');
      message = JSON.parse(text) as ClientMessage;
    } catch {
      sendError(socket, 'INVALID_PAYLOAD', 'Dữ liệu không đúng định dạng JSON');
      return;
    }

    if (!message || typeof message !== 'object') {
      sendError(socket, 'INVALID_PAYLOAD', 'Yêu cầu gói tin định dạng object');
      return;
    }

    const { action, boardId } = message;

    if (action !== 'JOIN_BOARD' && action !== 'LEAVE_BOARD') {
      sendError(socket, 'INVALID_ACTION', 'Hành động không được hỗ trợ');
      return;
    }

    if (!boardId || typeof boardId !== 'string' || !UUID_REGEX.test(boardId)) {
      sendError(socket, 'INVALID_PAYLOAD', 'boardId không đúng định dạng UUID');
      return;
    }

    if (action === 'JOIN_BOARD') {
      if (tokenExpiresAt && Date.now() > tokenExpiresAt) {
        clearExpiryTimer();
        closeExpiredSocket();
        return;
      }
      const seq = (boardIntentSeq.get(boardId) ?? 0) + 1;
      boardIntentSeq.set(boardId, seq);

      try {
        await checkBoardAccess(userId, boardId);
        if (socket.readyState !== WebSocket.OPEN || boardIntentSeq.get(boardId) !== seq) {
          return;
        }
        connectionRegistry.joinBoard(socket, boardId);
        const ack: ServerAckMessage = {
          event: 'JOINED_BOARD',
          boardId,
          occurredAt: new Date().toISOString(),
        };
        sendJson(socket, ack);
      } catch {
        if (socket.readyState === WebSocket.OPEN && boardIntentSeq.get(boardId) === seq) {
          sendError(socket, 'FORBIDDEN', 'Bạn không có quyền truy cập Bảng này');
        }
      }
      return;
    }

    if (action === 'LEAVE_BOARD') {
      const seq = (boardIntentSeq.get(boardId) ?? 0) + 1;
      boardIntentSeq.set(boardId, seq);
      connectionRegistry.leaveBoard(socket, boardId);
      const ack: ServerAckMessage = {
        event: 'LEFT_BOARD',
        boardId,
        occurredAt: new Date().toISOString(),
      };
      sendJson(socket, ack);
    }
  });

  socket.on('close', () => {
    clearExpiryTimer();
    connectionRegistry.unregister(socket);
  });

  socket.on('error', () => {
    clearExpiryTimer();
    connectionRegistry.unregister(socket);
    try {
      socket.terminate();
    } catch {
      // ignore
    }
  });
}

function runHeartbeat(): void {
  const now = Date.now();
  for (const [socket, meta] of connectionRegistry.getAllEntries()) {
    if (!meta.isAlive) {
      connectionRegistry.unregister(socket);
      try {
        socket.terminate();
      } catch {
        // ignore
      }
      continue;
    }

    if (meta.tokenExpiresAt && now > meta.tokenExpiresAt) {
      try {
        socket.close(4401, 'TOKEN_EXPIRED');
      } catch {
        socket.terminate();
      }
      connectionRegistry.unregister(socket);
      continue;
    }

    connectionRegistry.setAlive(socket, false);
    try {
      socket.ping();
    } catch {
      connectionRegistry.unregister(socket);
      socket.terminate();
    }
  }
}

export function closeRealtimeWebSocket(graceMs = 1_000): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  // Keep refs to every open socket (registry + wss.clients) so hung peers can be terminated.
  const sockets = new Set<WebSocket>();
  for (const [socket] of connectionRegistry.getAllEntries()) sockets.add(socket);
  for (const client of wss?.clients ?? []) sockets.add(client);

  for (const socket of sockets) {
    try {
      socket.close(1001, 'SERVER_SHUTDOWN');
    } catch {
      socket.terminate();
    }
    connectionRegistry.unregister(socket);
  }

  const server = wss;
  if (!server) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      wss = null;
      resolve();
    };
    // Peers that never complete the close handshake are force-terminated after the grace period
    // (ws default closeTimeout is 30s, which would outlive the process shutdown budget).
    const graceTimer = setTimeout(() => {
      for (const socket of sockets) {
        if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }
      setTimeout(finish, 50).unref();
    }, graceMs);
    graceTimer.unref();
    server.close(finish);
  });
}
