import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.js';
import { broadcastToBoard, sendToUser } from '../websocket/broadcaster.service.js';
import { connectionRegistry } from '../websocket/connection.registry.js';
import {
  REALTIME_EVENTS,
  type AiProposalUpdatedPayload,
} from '../websocket/websocket.types.js';

export type BoardChangeEvent = {
  boardId: string;
  change: string;
  occurredAt: string;
  eventId: string;
  schemaVersion: 1;
};

type RealtimeGateway = {
  emitBoardChange: (event: BoardChangeEvent) => Promise<void>;
  emitWorkspaceChange: (workspaceId: string, change: string) => Promise<void>;
  emitUserChange: (userId: string, change: 'notifications') => void;
  disconnectSession: (refreshTokenId: string) => Promise<void>;
  disconnectUser: (userId: string) => Promise<void>;
  disconnectBoard: (boardId: string) => Promise<void>;
  disconnectWorkspace: (workspaceId: string) => Promise<void>;
};

let gateway: RealtimeGateway | undefined;

export function registerRealtimeGateway(nextGateway: RealtimeGateway) {
  gateway = nextGateway;
  return () => {
    if (gateway === nextGateway) gateway = undefined;
  };
}

export async function emitBoardChange(boardId: string, change: string) {
  const occurredAt = new Date().toISOString();
  await gateway?.emitBoardChange({
    boardId,
    change,
    occurredAt,
    eventId: randomUUID(),
    schemaVersion: 1,
  });
  broadcastToBoard({
    boardId,
    event: REALTIME_EVENTS.BOARD_CHANGED,
    actor: { userId: 'system', fullName: 'System' },
    data: { boardId, change },
    occurredAt,
  });
}

export function emitUserChange(userId: string, change: 'notifications') {
  gateway?.emitUserChange(userId, change);
  sendToUser({
    userId,
    event: REALTIME_EVENTS.NOTIFICATION_CREATED,
    data: { change },
  });
}

export function emitAiProposalUpdated(userId: string, data: AiProposalUpdatedPayload) {
  sendToUser({
    userId,
    event: REALTIME_EVENTS.AI_PROPOSAL_UPDATED,
    data,
  });
}

export async function emitWorkspaceChange(workspaceId: string, change: string) {
  await gateway?.emitWorkspaceChange(workspaceId, change);
}

export async function disconnectRealtimeSession(refreshTokenId: string) {
  await gateway?.disconnectSession(refreshTokenId);
  connectionRegistry.closeByRefreshTokenId(refreshTokenId);
}

export async function disconnectRealtimeUser(userId: string) {
  await gateway?.disconnectUser(userId);
  connectionRegistry.closeByUserId(userId);
}

export async function disconnectRealtimeBoard(boardId: string) {
  await gateway?.disconnectBoard(boardId);
  connectionRegistry.closeByBoardId(boardId);
}

export async function disconnectRealtimeWorkspace(workspaceId: string) {
  await gateway?.disconnectWorkspace(workspaceId);
  try {
    const boards = await prisma.board.findMany({
      where: { workspaceId },
      select: { id: true },
    });
    for (const board of boards) {
      connectionRegistry.closeByBoardId(board.id);
    }
  } catch {
    // Ignore when database is not connected in unit tests
  }
}
