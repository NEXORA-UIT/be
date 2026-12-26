import { createHash } from 'node:crypto';
import { prisma } from '../../../infrastructure/database/prisma.js';

export const SECURITY_INCIDENT_TYPES = [
  'PROMPT_INJECTION',
  'OUTPUT_DLP',
  'CANARY_LEAK',
  'PANIC_REVOKE',
] as const;

export type SecurityIncidentType = (typeof SECURITY_INCIDENT_TYPES)[number];

export const BYPASSABLE_INCIDENT_TYPES: ReadonlySet<string> = new Set(['PROMPT_INJECTION']);

export const SECURITY_INCIDENT_SEVERITIES = ['MEDIUM', 'HIGH', 'CRITICAL'] as const;

export type SecurityIncidentSeverity = (typeof SECURITY_INCIDENT_SEVERITIES)[number];

export type SecurityIncidentAction = 'BLOCKED' | 'REDACTED' | 'REVOKED' | 'BYPASS_APPROVED';

export interface RecordSecurityIncidentInput {
  userId?: string | null;
  workspaceId?: string | null;
  boardId?: string | null;
  incidentType: SecurityIncidentType;
  severity: SecurityIncidentSeverity;
  actionTaken: SecurityIncidentAction;
  summary: string;
  promptHash?: string | null;
  isSynthetic?: boolean;
}

export function hashPrompt(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex');
}

export async function hasActiveBypass(
  userId: string,
  promptHash: string,
  scope?: { workspaceId?: string | null; boardId?: string | null },
): Promise<boolean> {
  try {
    const existing = await prisma.securityIncident.findFirst({
      where: {
        userId,
        promptHash,
        actionTaken: 'BYPASS_APPROVED',
        incidentType: { in: Array.from(BYPASSABLE_INCIDENT_TYPES) },
        bypassExpiresAt: { gt: new Date() },
        ...(scope?.workspaceId !== undefined ? { workspaceId: scope.workspaceId } : {}),
        ...(scope?.boardId !== undefined ? { boardId: scope.boardId } : {}),
      },
      select: { id: true },
    });
    return Boolean(existing);
  } catch {
    return false;
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[a-zA-Z0-9_-]{12,}\b/g,
  /\bAIza[a-zA-Z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[a-zA-Z0-9]{12,}\b/g,
  /\bBearer\s+[a-zA-Z0-9._-]{12,}\b/gi,
];

/**
 * Strips obvious credential patterns and caps length so SecurityIncident
 * summaries never store raw secrets or excessive text.
 */
export function sanitizeIncidentSummary(raw: string): string {
  let clean = raw.trim();
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED_SECRET]');
  }
  if (clean.length > 400) {
    return `${clean.slice(0, 397)}...`;
  }
  return clean || 'Security event recorded';
}

/**
 * Best-effort, non-blocking SecurityIncident persistence.
 * Never throws so security logging cannot break request handling.
 */
export async function recordSecurityIncident(input: RecordSecurityIncidentInput): Promise<void> {
  try {
    await prisma.securityIncident.create({
      data: {
        userId: input.userId ?? null,
        workspaceId: input.workspaceId ?? null,
        boardId: input.boardId ?? null,
        incidentType: input.incidentType,
        severity: input.severity,
        actionTaken: input.actionTaken,
        summary: sanitizeIncidentSummary(input.summary),
        promptHash: input.promptHash ?? null,
        isSynthetic: Boolean(input.isSynthetic),
      },
    });
  } catch {
    // Best-effort non-blocking: ignore DB write errors
  }
}
