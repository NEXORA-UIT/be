import { extname } from 'node:path';
import { AppError } from '../../../shared/errors/app.error.js';
import { ERROR_CODE } from '../../../shared/errors/error-code.js';

export const MAX_KB_FILE_BYTES = 15 * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.txt', 'text/plain'],
]);

export function normalizeUploadedFileName(originalName: string): string {
  let candidate = originalName.trim();
  // Multer/Busboy may decode UTF-8 filenames as Latin-1; recover UTF-8 when valid.
  if (/[\u0080-\u00ff]/.test(candidate)) {
    const recovered = Buffer.from(candidate, 'latin1').toString('utf8');
    if (!recovered.includes('\uFFFD') && recovered.trim().length > 0) {
      candidate = recovered.trim();
    }
  }
  const baseName = candidate
    .replace(/[\\/]/g, '_')
    .replace(/[\r\n\0]/g, '')
    .trim();
  if (!baseName) {
    throw new AppError(400, ERROR_CODE.validation, 'Invalid file name');
  }
  return baseName.slice(0, 255);
}

export function validateKnowledgeBaseFile(
  fileName: string,
  buffer: Buffer,
): {
  fileName: string;
  extension: string;
  mimeType: string;
} {
  const normalizedName = normalizeUploadedFileName(fileName);
  const extension = extname(normalizedName).toLowerCase();
  const mimeType = ALLOWED_EXTENSIONS.get(extension);
  if (!mimeType) {
    throw new AppError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Unsupported file type. Allowed formats: .pdf, .docx, .txt',
    );
  }
  if (buffer.byteLength === 0) {
    throw new AppError(400, ERROR_CODE.validation, 'Uploaded file cannot be empty');
  }
  if (buffer.byteLength > MAX_KB_FILE_BYTES) {
    throw new AppError(413, ERROR_CODE.payloadTooLarge, 'File size exceeds the 15MB limit');
  }
  return { fileName: normalizedName, extension: extension.slice(1), mimeType };
}

export function encodeRfc5987ValueChars(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildContentDisposition(fileName: string): string {
  const asciiFallback =
    fileName
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\;]/g, '_')
      .trim() || 'document';
  const encoded = encodeRfc5987ValueChars(fileName);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function buildKnowledgeDocumentStorageKey(
  workspaceId: string,
  boardId: string,
  documentId: string,
  fileName: string,
): string {
  const safeEncodedName = encodeRfc5987ValueChars(fileName);
  const candidate = `workspaces/${workspaceId}/boards/${boardId}/${documentId}/${safeEncodedName}`;
  if (candidate.length <= 512) {
    return candidate;
  }
  const ext =
    extname(fileName)
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '') || '.bin';
  return `workspaces/${workspaceId}/boards/${boardId}/${documentId}/document${ext}`;
}
