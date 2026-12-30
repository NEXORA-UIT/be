import { randomUUID } from 'node:crypto';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { attachmentStorage } from '../../../infrastructure/storage/attachment-storage.js';
import {
  assertValidAttachmentStorageKey,
  type ObjectStorage,
} from '../../../infrastructure/storage/object-storage.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
} from '../../../shared/authorization/access.service.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { runBoardTransaction } from './board-transaction.service.js';

export type BoardMediaKind = 'cover' | 'background';

export const MAX_BOARD_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB

export const ALLOWED_BOARD_MEDIA_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

export function detectBoardMediaMimeType(buffer: Buffer): string | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function buildBoardMediaUrl(boardId: string, kind: BoardMediaKind, storageKey: string): string {
  return `/api/v1/boards/${boardId}/${kind}/${storageKey}`;
}

export async function uploadBoardMedia(
  userId: string,
  boardId: string,
  kind: BoardMediaKind,
  file: { buffer: Buffer; originalname?: string; mimetype?: string },
  storage: ObjectStorage = attachmentStorage,
) {
  await requireBoardWriteAccess(userId, boardId);

  if (!file.buffer || file.buffer.byteLength < 1) {
    throw new AppError(400, 'BOARD_MEDIA_EMPTY', 'Tệp ảnh không được để trống');
  }
  if (file.buffer.byteLength > MAX_BOARD_MEDIA_BYTES) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Dung lượng ảnh tối đa là 10MB');
  }

  const detectedMime = detectBoardMediaMimeType(file.buffer);
  if (!detectedMime || !ALLOWED_BOARD_MEDIA_MIMES.has(detectedMime)) {
    throw new AppError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Chỉ hỗ trợ ảnh PNG, JPEG hoặc WEBP hợp lệ (không chấp nhận SVG)',
    );
  }

  const storageKey = randomUUID();
  const ext = EXTENSION_BY_MIME[detectedMime] ?? 'bin';
  const fileName = `board-${kind}-${storageKey}.${ext}`;
  const mediaUrl = buildBoardMediaUrl(boardId, kind, storageKey);

  const storedKey = await storage.put(file.buffer, {
    storageKey,
    contentType: detectedMime,
    fileName,
    contentDisposition: 'inline',
  });

  try {
    return await runBoardTransaction(async (tx) => {
      const board = await tx.board.findUnique({
        where: { id: boardId },
        select: {
          id: true,
          coverStorageKey: true,
          backgroundStorageKey: true,
        },
      });
      if (!board) throw accessErrors.notFound('Board');

      const oldKey = kind === 'cover' ? board.coverStorageKey : board.backgroundStorageKey;

      const updated = await tx.board.update({
        where: { id: boardId },
        data:
          kind === 'cover'
            ? { coverUrl: mediaUrl, coverStorageKey: storedKey }
            : { backgroundUrl: mediaUrl, backgroundStorageKey: storedKey },
        select: {
          id: true,
          coverUrl: true,
          coverStorageKey: true,
          backgroundUrl: true,
          backgroundStorageKey: true,
          backgroundPreset: true,
        },
      });

      if (oldKey && oldKey !== storedKey) {
        await tx.pendingObjectCleanup.upsert({
          where: { storageKey: oldKey },
          create: { storageKey: oldKey },
          update: { nextAttemptAt: new Date() },
        });
      }

      return updated;
    });
  } catch (error) {
    try {
      await storage.delete(storedKey);
    } catch {
      await prisma.pendingObjectCleanup
        .upsert({
          where: { storageKey: storedKey },
          create: { storageKey: storedKey },
          update: {},
        })
        .catch(() => undefined);
    }
    throw error;
  }
}

export async function deleteBoardMedia(userId: string, boardId: string, kind: BoardMediaKind) {
  await requireBoardWriteAccess(userId, boardId);

  return runBoardTransaction(async (tx) => {
    const board = await tx.board.findUnique({
      where: { id: boardId },
      select: {
        id: true,
        coverStorageKey: true,
        backgroundStorageKey: true,
      },
    });
    if (!board) throw accessErrors.notFound('Board');

    const oldKey = kind === 'cover' ? board.coverStorageKey : board.backgroundStorageKey;

    const updated = await tx.board.update({
      where: { id: boardId },
      data:
        kind === 'cover'
          ? { coverUrl: null, coverStorageKey: null }
          : { backgroundUrl: null, backgroundStorageKey: null },
      select: {
        id: true,
        coverUrl: true,
        coverStorageKey: true,
        backgroundUrl: true,
        backgroundStorageKey: true,
        backgroundPreset: true,
      },
    });

    if (oldKey) {
      await tx.pendingObjectCleanup.upsert({
        where: { storageKey: oldKey },
        create: { storageKey: oldKey },
        update: { nextAttemptAt: new Date() },
      });
    }

    return updated;
  });
}

export async function getBoardMedia(
  userId: string,
  boardId: string,
  kind: BoardMediaKind,
  storageKey: string,
  storage: ObjectStorage = attachmentStorage,
): Promise<{ content: Buffer; contentType: string }> {
  await requireBoardAccess(userId, boardId);

  try {
    assertValidAttachmentStorageKey(storageKey);
  } catch {
    throw accessErrors.notFound('Board media');
  }

  const board = await prisma.board.findUnique({
    where: { id: boardId },
    select: {
      coverStorageKey: true,
      backgroundStorageKey: true,
    },
  });
  if (!board) throw accessErrors.notFound('Board');

  const expectedKey = kind === 'cover' ? board.coverStorageKey : board.backgroundStorageKey;
  if (!expectedKey || expectedKey !== storageKey) {
    throw accessErrors.notFound('Board media');
  }

  let content: Buffer;
  try {
    content = await storage.get(storageKey);
  } catch {
    throw accessErrors.notFound('Board media');
  }

  const contentType = detectBoardMediaMimeType(content);
  if (!contentType || !ALLOWED_BOARD_MEDIA_MIMES.has(contentType)) {
    throw accessErrors.notFound('Board media');
  }

  return { content, contentType };
}
