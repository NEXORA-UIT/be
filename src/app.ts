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

const allowedOrigins = (
  process.env.CORS_ORIGINS ??
  process.env.FRONTEND_URL ??
  'http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000'
)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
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
      'X-Idempotency-Key',
      'X-Internal-Service-Key',
    ],
  }),
);

app.use(cookieParser());

const globalApiRateLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
  limit: Number(process.env.RATE_LIMIT_MAX_REQUESTS ?? 300),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () =>
    process.env.NODE_ENV === 'test' ||
    process.env.DISABLE_GLOBAL_RATE_LIMIT?.toLowerCase() === 'true',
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
const parseJson = express.json({ limit: '32kb' });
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
