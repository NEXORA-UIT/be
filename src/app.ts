import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import { apiRouter } from './routes/index.js';
import { swaggerRouter } from './docs/swagger.js';
import { errorMiddleware } from './shared/middlewares/error.middleware.js';
import { realtimeMutationMiddleware } from './infrastructure/realtime/realtime-mutation.middleware.js';

export const app = express();
app.set('trust proxy', 1);

export function parseAllowedOrigins(
  rawOrigins: string | undefined = process.env.CORS_ORIGINS?.trim() ||
    process.env.FRONTEND_URL?.trim(),
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string[] {
  const isProd = nodeEnv === 'production';
  const source =
    rawOrigins?.trim() ||
    (isProd ? '' : 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000');
  const origins = source
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (origins.includes('*')) {
    throw new Error(
      'CORS_ORIGINS cannot contain wildcard "*" when credentials: true is enabled; specify explicit origins.',
    );
  }
  if (isProd && origins.length === 0) {
    console.warn(
      '[cors] Neither CORS_ORIGINS nor FRONTEND_URL is set in production; cross-origin browser requests will be rejected.',
    );
  }
  return origins;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const allowedOrigins = parseAllowedOrigins();

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      const normalized = origin ? origin.replace(/\/+$/, '') : origin;
      if (!normalized || allowedOrigins.includes(normalized)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Idempotency-Key',
      'X-Internal-Service-Key',
      'x-file-name-b64',
      'x-file-name',
    ],
    exposedHeaders: ['Content-Disposition'],
  }),
);

app.use(cookieParser());

// NOTE: uses express-rate-limit's default in-process MemoryStore, so limits are per-replica
// (single-replica deployments only). For multi-replica deployments attach a shared Redis store
// (e.g. rate-limit-redis) via the store option. panic-revoke already uses a Redis Lua limiter.
const globalApiRateLimiter = rateLimit({
  windowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  limit: parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 300),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (request) =>
    process.env.NODE_ENV === 'test' ||
    process.env.DISABLE_GLOBAL_RATE_LIMIT?.toLowerCase() === 'true' ||
    request.path.startsWith('/internal/') ||
    request.path === '/github/webhooks' ||
    request.path === '/github/webhooks/',
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests, please try again later.',
    },
  },
});

// GitHub webhook HMAC needs the exact raw bytes: mount raw parser BEFORE express.json().
app.use('/api/v1/github/webhooks', express.raw({ type: 'application/json', limit: '2mb' }));
// AI chat supports larger multi-turn payloads (256kb).
app.use('/api/v1/boards/:boardId/ai/chat', express.json({ limit: '256kb' }));
// Default JSON body limit (256kb) supports 20,000-char Vietnamese Markdown payloads.
const parseJson = express.json({ limit: '256kb' });
app.use(parseJson);

// Swagger UI Documentation
app.use('/api/docs', swaggerRouter);

// Health check endpoints (bypass global rate limiter & realtime mutation middleware)
app.get('/health', (_request, response) => {
  response.json({
    status: 'ok',
    service: 'nexora-api',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/v1/health', (_request, response) => {
  response.json({
    status: 'ok',
    service: 'nexora-api',
    timestamp: new Date().toISOString(),
  });
});

// REST API v1 routes
app.use('/api/v1', globalApiRateLimiter);
app.use('/api/v1', realtimeMutationMiddleware);
app.use('/api/v1', apiRouter);

app.get('/', (_request, response) => {
  response.json({ status: 'ok', service: 'nexora-api' });
});

app.use(errorMiddleware);
