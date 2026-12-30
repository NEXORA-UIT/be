import { AppError } from '../../../shared/errors/app.error.js';

export interface AiDocumentUploadParams {
  file: Buffer;
  fileName: string;
  mimeType: string;
  boardId: string;
  uploadedBy: string;
  documentId: string;
  processingGeneration: string;
  storageKey: string;
  reclaim?: boolean;
}

export interface AiDocumentUploadResult {
  document_id: string;
  status: string;
  chunk_count: number;
  total_tokens?: number;
  processing_generation?: string | null;
}

export interface AiDocumentDeleteResult {
  document_id: string;
  deleted: boolean;
  chunks_deleted: number;
}

export interface AiCitation {
  chunk_id: string;
  document_id: string;
  file_name: string;
  page_number?: number | null;
  start_offset?: number | null;
  end_offset?: number | null;
  snippet?: string | null;
}

export interface AiAnswerParams {
  boardId: string;
  question: string;
  topK?: number;
  candidateK?: number;
  signal?: AbortSignal;
}

export interface AiAnswerResult {
  question: string;
  board_id: string;
  answer: string;
  refused: boolean;
  citations: AiCitation[];
}

export class AiServiceError extends AppError {
  constructor(
    status: number,
    code: string,
    message: string,
    public readonly upstreamStatus?: number,
  ) {
    super(status, code, message);
    this.name = 'AiServiceError';
  }
}

export interface AiServiceClient {
  uploadDocument(params: AiDocumentUploadParams): Promise<AiDocumentUploadResult>;
  deleteDocument(params: { documentId: string; boardId: string }): Promise<AiDocumentDeleteResult>;
  answerQuestion(params: AiAnswerParams): Promise<AiAnswerResult>;
}

function getAiServiceConfig() {
  const baseUrl = (process.env.AI_SERVICE_URL?.trim() || 'http://localhost:8000').replace(
    /\/+$/,
    '',
  );
  const apiKey = process.env.AI_SERVICE_API_KEY?.trim() || '';
  const defaultTimeoutMs = Number(process.env.AI_SERVICE_TIMEOUT_MS ?? 120_000);
  const timeoutMs =
    Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs > 0 ? defaultTimeoutMs : 120_000;
  return { baseUrl, apiKey, timeoutMs };
}

function requireApiKey(apiKey: string): string {
  if (!apiKey) {
    throw new AiServiceError(503, 'AI_SERVICE_UNAVAILABLE', 'AI service API key is not configured');
  }
  return apiKey;
}

async function extractErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `AI service returned HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as { detail?: unknown; message?: unknown };
      if (typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail;
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message;
    } catch {
      // Not JSON
    }
    return `AI service returned HTTP ${response.status}`;
  } catch {
    return `AI service returned HTTP ${response.status}`;
  }
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return externalSignal;
}

export function createAiServiceClient(fetchImpl: typeof fetch = fetch): AiServiceClient {
  return {
    async uploadDocument(params: AiDocumentUploadParams): Promise<AiDocumentUploadResult> {
      const { baseUrl, apiKey, timeoutMs } = getAiServiceConfig();
      const key = requireApiKey(apiKey);

      const form = new FormData();
      const blob = new Blob([new Uint8Array(params.file)], {
        type: params.mimeType || 'application/octet-stream',
      });
      form.append('file', blob, params.fileName);
      form.append('board_id', params.boardId);
      form.append('uploaded_by', params.uploadedBy);
      form.append('document_id', params.documentId);
      form.append('processing_generation', params.processingGeneration);
      form.append('storage_key', params.storageKey);
      if (params.reclaim) {
        form.append('reclaim', 'true');
      }

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/v1/documents`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
          },
          body: form,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const isTimeout =
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        throw new AiServiceError(
          isTimeout ? 504 : 502,
          isTimeout ? 'AI_SERVICE_TIMEOUT' : 'AI_SERVICE_UNREACHABLE',
          isTimeout ? 'AI document ingestion timed out' : 'Unable to reach AI service',
        );
      }

      if (!response.ok) {
        const detail = await extractErrorDetail(response);
        const mappedStatus =
          response.status >= 400 && response.status < 500 ? response.status : 502;
        throw new AiServiceError(mappedStatus, 'AI_INGESTION_FAILED', detail, response.status);
      }

      return (await response.json()) as AiDocumentUploadResult;
    },

    async deleteDocument(params: {
      documentId: string;
      boardId: string;
    }): Promise<AiDocumentDeleteResult> {
      const { baseUrl, apiKey } = getAiServiceConfig();
      const key = requireApiKey(apiKey);
      const url = `${baseUrl}/v1/documents/${encodeURIComponent(params.documentId)}?board_id=${encodeURIComponent(params.boardId)}`;

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${key}`,
          },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        const isTimeout =
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        throw new AiServiceError(
          isTimeout ? 504 : 502,
          isTimeout ? 'AI_SERVICE_TIMEOUT' : 'AI_SERVICE_UNREACHABLE',
          isTimeout ? 'AI document delete timed out' : 'Unable to reach AI service',
        );
      }

      if (!response.ok) {
        const detail = await extractErrorDetail(response);
        throw new AiServiceError(
          response.status === 404 ? 404 : 502,
          'AI_DELETE_FAILED',
          detail,
          response.status,
        );
      }

      return (await response.json()) as AiDocumentDeleteResult;
    },

    async answerQuestion(params: AiAnswerParams): Promise<AiAnswerResult> {
      const { baseUrl, apiKey, timeoutMs } = getAiServiceConfig();
      const key = requireApiKey(apiKey);

      const body: Record<string, unknown> = {
        question: params.question,
        board_id: params.boardId,
      };
      if (params.topK !== undefined) body.top_k = params.topK;
      if (params.candidateK !== undefined) body.candidate_k = params.candidateK;

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/v1/answer`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
          signal: combineSignals(Math.max(timeoutMs, 70_000), params.signal),
        });
      } catch (error) {
        const isTimeout =
          error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        throw new AiServiceError(
          isTimeout ? 504 : 502,
          isTimeout ? 'AI_SERVICE_TIMEOUT' : 'AI_SERVICE_UNREACHABLE',
          isTimeout ? 'AI answer request timed out' : 'Unable to reach AI service',
        );
      }

      if (!response.ok) {
        const detail = await extractErrorDetail(response);
        const mappedStatus =
          (response.status >= 400 && response.status < 500) || response.status === 503
            ? response.status
            : 502;
        throw new AiServiceError(mappedStatus, 'AI_ANSWER_FAILED', detail, response.status);
      }

      return (await response.json()) as AiAnswerResult;
    },
  };
}

export const aiServiceClient: AiServiceClient = createAiServiceClient();
