import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { estimateLlmCostUsd, PROPOSAL_TTL_MS } from '../../src/modules/ai/services/ai-agent.service.js';
import {
  BYPASSABLE_INCIDENT_TYPES,
  SECURITY_INCIDENT_SEVERITIES,
  SECURITY_INCIDENT_TYPES,
  sanitizeIncidentSummary,
} from '../../src/modules/system-admin/services/security-incident.service.js';
import {
  FUNCTIONAL_ROLES,
  updateBoardMemberSchema,
} from '../../src/modules/boards/dto/board.schema.js';
import {
  LLM_PROVIDER_TEST_ENDPOINTS,
  shouldFallbackOnLlmStatus,
} from '../../src/modules/workspaces/services/workspace-llm.service.js';

describe('BE#17 review fixes (unit tests, no DB required)', () => {
  it('enforces 24h PROPOSAL_TTL_MS', () => {
    assert.equal(PROPOSAL_TTL_MS, 24 * 60 * 60 * 1000);
  });

  it('allows bypass only for PROMPT_INJECTION and rejects CANARY_LEAK / OUTPUT_DLP / PANIC_REVOKE', () => {
    assert.equal(BYPASSABLE_INCIDENT_TYPES.has('PROMPT_INJECTION'), true);
    assert.equal(BYPASSABLE_INCIDENT_TYPES.has('CANARY_LEAK'), false);
    assert.equal(BYPASSABLE_INCIDENT_TYPES.has('OUTPUT_DLP'), false);
    assert.equal(BYPASSABLE_INCIDENT_TYPES.has('PANIC_REVOKE'), false);
    assert.deepEqual(SECURITY_INCIDENT_TYPES, [
      'PROMPT_INJECTION',
      'OUTPUT_DLP',
      'CANARY_LEAK',
      'PANIC_REVOKE',
    ]);
    assert.deepEqual(SECURITY_INCIDENT_SEVERITIES, ['MEDIUM', 'HIGH', 'CRITICAL']);
  });

  it('computes per-provider/model LLM costs without defaulting to DeepSeek', () => {
    assert.equal(estimateLlmCostUsd('deepseek', 'deepseek-chat', 1_000_000, 1_000_000), 0.42);
    assert.equal(estimateLlmCostUsd('deepseek', 'deepseek-reasoner', 1_000_000, 1_000_000), 2.74);
    assert.equal(estimateLlmCostUsd('gemini', 'gemini-2.5-flash', 1_000_000, 1_000_000), 0.75);
    assert.equal(estimateLlmCostUsd('gemini', 'gemini-2.5-pro', 1_000_000, 1_000_000), 6.25);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4o-mini', 1_000_000, 1_000_000), 0.75);
    assert.equal(estimateLlmCostUsd('openai', 'gpt-4o', 1_000_000, 1_000_000), 12.5);
    assert.equal(estimateLlmCostUsd('unknown', 'unknown', 1_000_000, 1_000_000), 0);
  });

  it('supports functionalRole and up to 30 skills in unified updateBoardMemberSchema', () => {
    const valid = updateBoardMemberSchema.safeParse({
      functionalRole: 'BE_DEV',
      skills: Array.from({ length: 30 }, (_, i) => `skill-${i + 1}`),
    });
    assert.equal(valid.success, true);

    const tooManySkills = updateBoardMemberSchema.safeParse({
      skills: Array.from({ length: 31 }, (_, i) => `skill-${i + 1}`),
    });
    assert.equal(tooManySkills.success, false);

    const invalidRole = updateBoardMemberSchema.safeParse({
      functionalRole: 'INVALID_ROLE',
    });
    assert.equal(invalidRole.success, false);

    const emptyPayload = updateBoardMemberSchema.safeParse({});
    assert.equal(emptyPayload.success, false);

    assert.ok(FUNCTIONAL_ROLES.includes('QA_TESTER'));
  });

  it('sanitizes secrets and enforces BYOK fallback & allowlist rules', () => {
    const raw = 'Leaked key AIzaSyAbCdEfGhIjKlMnOpQrSt';
    const sanitized = sanitizeIncidentSummary(raw);
    assert.ok(!sanitized.includes('AIzaSy'));
    assert.ok(sanitized.includes('[REDACTED_SECRET]'));
    assert.equal(shouldFallbackOnLlmStatus(429), true);
    assert.equal(shouldFallbackOnLlmStatus(401), false);
    assert.equal(
      LLM_PROVIDER_TEST_ENDPOINTS.gemini,
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
  });
});
