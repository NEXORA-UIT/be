import { SystemRole, UserStatus } from '@prisma/client';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import { redis } from '../../../infrastructure/redis/client.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { requireAuth } from '../../auth/middlewares/require-auth.middleware.js';
import {
  SECURITY_INCIDENT_SEVERITIES,
  SECURITY_INCIDENT_TYPES,
} from '../services/security-incident.service.js';
import {
  approveSecurityIncidentBypass,
  getAiKillSwitch,
  getAiUsageSummary,
  getSecurityOverview,
  listAdminUsers,
  listAdminWorkspaces,
  listSecurityIncidents,
  listSystemAuditLogs,
  panicRevokeAllTokens,
  revokeSecurityIncidentBypass,
  setAiKillSwitch,
  updateAdminUserStatus,
  updateWorkspaceFreeze,
} from '../services/system-admin.service.js';

const uuid = z.string().uuid();
const incidentTypeSchema = z.enum(SECURITY_INCIDENT_TYPES);
const incidentSeveritySchema = z.enum(SECURITY_INCIDENT_SEVERITIES);
const pageSchema = z.coerce.number().int().min(1).default(1);
const limitSchema = z.coerce.number().int().min(1).max(100).default(20);

const killSwitchSchema = z.object({
  isAiDisabled: z.boolean(),
  maintenanceMessage: z.string().trim().max(500).nullable().optional(),
});

const userStatusSchema = z.object({
  status: z.enum([UserStatus.ACTIVE, UserStatus.LOCKED]),
});

const freezeSchema = z.object({
  isFrozen: z.boolean(),
});

const panicRevokeSchema = z.object({
  confirm: z.literal('REVOKE_ALL'),
  revokeSessions: z.boolean().optional(),
});

const approveBypassSchema = z.object({
  ttlMinutes: z.number().int().min(1).max(60).default(15),
  note: z.string().trim().max(300).optional(),
});

const PANIC_REVOKE_WINDOW_MS = 60_000;
const PANIC_REVOKE_WINDOW_SECONDS = Math.ceil(PANIC_REVOKE_WINDOW_MS / 1000);
const PANIC_REVOKE_MAX_REQUESTS = 5;
const PANIC_REVOKE_REDIS_PREFIX = 'nexora:ratelimit:panic-revoke:';
const PANIC_REVOKE_LUA_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;
const panicRevokeRateMap = new Map<string, number[]>();

type PanicRevokeRedisClient = {
  isReady?: boolean;
  eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
};

export function resetPanicRevokeRateLimitMemory(): void {
  panicRevokeRateMap.clear();
}

export async function enforcePanicRevokeRateLimit(
  adminUserId: string,
  redisClient: PanicRevokeRedisClient = redis,
): Promise<void> {
  if (redisClient.isReady) {
    try {
      const redisKey = `${PANIC_REVOKE_REDIS_PREFIX}${adminUserId}`;
      const rawCount = await redisClient.eval(PANIC_REVOKE_LUA_SCRIPT, {
        keys: [redisKey],
        arguments: [String(PANIC_REVOKE_WINDOW_SECONDS)],
      });
      const count = Number(rawCount);
      if (!Number.isSafeInteger(count) || count < 1) {
        throw new Error(`Unexpected non-numeric Redis rate limit count: ${String(rawCount)}`);
      }
      if (count > PANIC_REVOKE_MAX_REQUESTS) {
        throw new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many panic-revoke requests');
      }
      return;
    } catch (error) {
      if (error instanceof AppError) throw error;
      console.warn(
        '[security] panic-revoke Redis rate limiter failed; falling back to in-memory map',
        {
          adminUserId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  } else {
    console.warn(
      '[security] Redis not ready; using in-memory fallback for panic-revoke rate limiter',
      {
        adminUserId,
      },
    );
  }

  const now = Date.now();
  // Prune expired entries across all keys to prevent unbounded Map growth
  for (const [key, list] of panicRevokeRateMap.entries()) {
    const active = list.filter((ts) => now - ts < PANIC_REVOKE_WINDOW_MS);
    if (active.length === 0) {
      panicRevokeRateMap.delete(key);
    } else if (active.length !== list.length) {
      panicRevokeRateMap.set(key, active);
    }
  }
  const timestamps = panicRevokeRateMap.get(adminUserId) ?? [];
  if (timestamps.length >= PANIC_REVOKE_MAX_REQUESTS) {
    throw new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many panic-revoke requests');
  }
  timestamps.push(now);
  panicRevokeRateMap.set(adminUserId, timestamps);
}

export function requireSystemAdmin(request: Request, _response: Response, next: NextFunction) {
  if (!request.user || request.user.systemRole !== SystemRole.SYSTEM_ADMIN) {
    next(new AppError(403, 'FORBIDDEN', 'System Administrator access required'));
    return;
  }
  next();
}

function paramUuid(request: Request, name: string): string {
  const parsed = uuid.safeParse(request.params[name]);
  if (!parsed.success) throw new AppError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
  return parsed.data;
}

const wrap =
  (fn: (request: Request, response: Response) => Promise<void>): RequestHandler =>
  (request, response, next) => {
    fn(request, response).catch(next);
  };

export const systemAdminRouter = Router();
systemAdminRouter.use(requireAuth, requireSystemAdmin);

systemAdminRouter.get(
  '/ai/kill-switch',
  wrap(async (_request, response) => {
    response.json({ success: true, data: await getAiKillSwitch() });
  }),
);

const toggleKillSwitchHandler = wrap(async (request, response) => {
  const parsed = killSwitchSchema.safeParse(request.body);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid kill-switch payload');
  }
  const data = await setAiKillSwitch(request.auth.userId, parsed.data);
  response.json({ success: true, data });
});

systemAdminRouter.post('/ai/kill-switch', toggleKillSwitchHandler);
systemAdminRouter.patch('/ai/kill-switch', toggleKillSwitchHandler);

systemAdminRouter.get(
  '/users',
  wrap(async (request, response) => {
    const page = pageSchema.safeParse(request.query.page);
    const limit = limitSchema.safeParse(request.query.limit);
    if (!page.success || !limit.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters');
    }
    const rawStatus =
      typeof request.query.status === 'string' ? request.query.status.toUpperCase() : undefined;
    const status =
      rawStatus === UserStatus.ACTIVE || rawStatus === UserStatus.LOCKED ? rawStatus : undefined;
    const q = typeof request.query.q === 'string' ? request.query.q : undefined;
    response.json({
      success: true,
      data: await listAdminUsers({ q, status, page: page.data, limit: limit.data }),
    });
  }),
);

systemAdminRouter.patch(
  '/users/:userId/status',
  wrap(async (request, response) => {
    const parsed = userStatusSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'status must be ACTIVE or LOCKED');
    }
    const data = await updateAdminUserStatus(
      request.auth.userId,
      paramUuid(request, 'userId'),
      parsed.data.status,
    );
    response.json({ success: true, data });
  }),
);

systemAdminRouter.get(
  '/workspaces',
  wrap(async (request, response) => {
    const page = pageSchema.safeParse(request.query.page);
    const limit = limitSchema.safeParse(request.query.limit);
    if (!page.success || !limit.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters');
    }
    const rawStatus =
      typeof request.query.status === 'string' ? request.query.status.toUpperCase() : undefined;
    const status =
      rawStatus === 'ACTIVE' || rawStatus === 'FROZEN' || rawStatus === 'ARCHIVED'
        ? rawStatus
        : undefined;
    const q = typeof request.query.q === 'string' ? request.query.q : undefined;
    response.json({
      success: true,
      data: await listAdminWorkspaces({ q, status, page: page.data, limit: limit.data }),
    });
  }),
);

systemAdminRouter.patch(
  '/workspaces/:id/freeze',
  wrap(async (request, response) => {
    const parsed = freezeSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'isFrozen must be a boolean');
    }
    const data = await updateWorkspaceFreeze(
      paramUuid(request, 'id'),
      parsed.data.isFrozen,
      request.auth.userId,
    );
    response.json({ success: true, data });
  }),
);

systemAdminRouter.get(
  '/security/overview',
  wrap(async (_request, response) => {
    response.json({ success: true, data: await getSecurityOverview() });
  }),
);

systemAdminRouter.post(
  '/security/panic-revoke',
  wrap(async (request, response) => {
    const parsed = panicRevokeSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Confirmation body { confirm: "REVOKE_ALL" } is required',
      );
    }
    await enforcePanicRevokeRateLimit(request.auth.userId);
    response.json({
      success: true,
      data: await panicRevokeAllTokens(request.auth.userId, {
        revokeSessions: parsed.data.revokeSessions,
      }),
    });
  }),
);

systemAdminRouter.get(
  '/security/incidents',
  wrap(async (request, response) => {
    const page = pageSchema.safeParse(request.query.page);
    const limit = limitSchema.safeParse(request.query.limit);
    if (!page.success || !limit.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters');
    }
    const rawIncidentType =
      typeof request.query.incidentType === 'string' && request.query.incidentType.trim()
        ? request.query.incidentType.trim().toUpperCase()
        : undefined;
    let incidentType: string | undefined;
    if (rawIncidentType !== undefined) {
      const parsedType = incidentTypeSchema.safeParse(rawIncidentType);
      if (!parsedType.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid incidentType filter');
      }
      incidentType = parsedType.data;
    }

    const rawSeverity =
      typeof request.query.severity === 'string' && request.query.severity.trim()
        ? request.query.severity.trim().toUpperCase()
        : undefined;
    let severity: string | undefined;
    if (rawSeverity !== undefined) {
      const parsedSeverity = incidentSeveritySchema.safeParse(rawSeverity);
      if (!parsedSeverity.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid severity filter');
      }
      severity = parsedSeverity.data;
    }
    const includeSynthetic = request.query.includeSynthetic === 'true';

    response.json({
      success: true,
      data: await listSecurityIncidents({
        page: page.data,
        limit: limit.data,
        incidentType,
        severity,
        includeSynthetic,
      }),
    });
  }),
);

systemAdminRouter.post(
  '/security/incidents/:incidentId/approve-bypass',
  wrap(async (request, response) => {
    const incidentId = paramUuid(request, 'incidentId');
    const parsed = approveBypassSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid bypass approval payload');
    }
    const data = await approveSecurityIncidentBypass(request.auth.userId, incidentId, parsed.data);
    response.json({ success: true, data });
  }),
);

systemAdminRouter.post(
  '/security/incidents/:incidentId/revoke-bypass',
  wrap(async (request, response) => {
    const incidentId = paramUuid(request, 'incidentId');
    const data = await revokeSecurityIncidentBypass(request.auth.userId, incidentId);
    response.json({ success: true, data });
  }),
);

systemAdminRouter.get(
  '/ai-usage/summary',
  wrap(async (_request, response) => {
    response.json({ success: true, data: await getAiUsageSummary() });
  }),
);

systemAdminRouter.get(
  '/audit-logs',
  wrap(async (request, response) => {
    const page = pageSchema.safeParse(request.query.page);
    const limit = limitSchema.safeParse(request.query.limit);
    if (!page.success || !limit.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid pagination parameters');
    }
    const rawActorId =
      typeof request.query.actorId === 'string' && request.query.actorId.trim()
        ? request.query.actorId.trim()
        : undefined;
    let actorId: string | undefined;
    if (rawActorId !== undefined) {
      const parsedActor = uuid.safeParse(rawActorId);
      if (!parsedActor.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid actorId');
      }
      actorId = parsedActor.data;
    }
    const action =
      typeof request.query.action === 'string' && request.query.action.trim()
        ? request.query.action.trim()
        : undefined;
    const q =
      typeof request.query.q === 'string' && request.query.q.trim()
        ? request.query.q.trim()
        : undefined;

    response.json({
      success: true,
      data: await listSystemAuditLogs({
        page: page.data,
        limit: limit.data,
        action,
        actorId,
        q,
      }),
    });
  }),
);
