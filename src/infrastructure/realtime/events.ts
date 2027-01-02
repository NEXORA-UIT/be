import { randomUUID } from 'node:crypto';

export type BoardChangeEvent = {
  boardId: string;
  change: string;
  occurredAt: string;
  eventId: string;
  schemaVersion: 1;
};

export type AiProposalUpdatedPayload = {
  boardId: string | null;
  proposalId: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  actionType?: string;
  decidedBy?: string;
  conversationId?: string | null;
};

export type WikiIndexUpdatedPayload = {
  pageId: string;
  workspaceId: string;
  boardId: string | null;
  indexStatus: 'IDLE' | 'QUEUED' | 'INDEXING' | 'READY' | 'FAILED';
  chunkCount: number;
  indexError: string | null;
  lastIndexedAt: string | null;
};

export type AiJobUpdatedPayload = {
  jobId: string;
  workspaceId: string;
  createdBy: string;
  boardId: string | null;
  type: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  progress: number;
  targetId: string | null;
  resultJson: unknown;
  error: string | null;
};

type RealtimeGateway = {
  emitBoardChange: (event: BoardChangeEvent) => Promise<void>;
  emitWorkspaceChange: (workspaceId: string, change: string) => Promise<void>;
  emitUserChange: (userId: string, change: 'notifications') => void;
  emitAiProposalUpdated: (userId: string, data: AiProposalUpdatedPayload) => void;
  emitWikiIndexUpdated?: (data: WikiIndexUpdatedPayload) => void;
  emitAiJobUpdated?: (data: AiJobUpdatedPayload) => void;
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
}

export function emitUserChange(userId: string, change: 'notifications') {
  gateway?.emitUserChange(userId, change);
}

export function emitAiProposalUpdated(userId: string, data: AiProposalUpdatedPayload) {
  gateway?.emitAiProposalUpdated(userId, data);
}

export function emitWikiIndexUpdated(data: WikiIndexUpdatedPayload) {
  gateway?.emitWikiIndexUpdated?.(data);
}

export function emitAiJobUpdated(data: AiJobUpdatedPayload) {
  gateway?.emitAiJobUpdated?.(data);
}

export async function emitWorkspaceChange(workspaceId: string, change: string) {
  await gateway?.emitWorkspaceChange(workspaceId, change);
}

export async function disconnectRealtimeSession(refreshTokenId: string) {
  await gateway?.disconnectSession(refreshTokenId);
}

export async function disconnectRealtimeUser(userId: string) {
  await gateway?.disconnectUser(userId);
}

export async function disconnectRealtimeBoard(boardId: string) {
  await gateway?.disconnectBoard(boardId);
}

export async function disconnectRealtimeWorkspace(workspaceId: string) {
  await gateway?.disconnectWorkspace(workspaceId);
}
