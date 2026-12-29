import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { CardPriority, ListStatusGroup } from '@prisma/client';
import { prisma } from '../../src/infrastructure/database/prisma.js';
import { flushSafeDlpStreamWindow } from '../../src/modules/ai/services/ai-agent.service.js';
import {
  generateSrsSprintPlan,
  updateBoardMemberProfile,
  updateBoardPlaybook,
} from '../../src/modules/boards/services/board-playbook.service.js';
import { createBoard } from '../../src/modules/boards/services/board.service.js';
import { redactSecrets } from '../../src/modules/knowledge-base/utils/secret-redaction.util.js';
import {
  testWorkspaceLlmKey,
  upsertWorkspaceLlmConfig,
} from '../../src/modules/workspaces/services/workspace-llm.service.js';
import { createWorkspace } from '../../src/modules/workspaces/services/workspace.service.js';

function simulateChunkedDlpStream(
  fullText: string,
  chunkSize: number,
): {
  chunksEmitted: string[];
  finalOutput: string;
} {
  let pending = '';
  const chunksEmitted: string[] = [];
  for (let i = 0; i < fullText.length; i += chunkSize) {
    const piece = fullText.slice(i, i + chunkSize);
    pending += piece;
    const { safeChunk, remainingWindow } = flushSafeDlpStreamWindow(pending, 192);
    pending = remainingWindow;
    if (safeChunk) chunksEmitted.push(safeChunk);
  }
  if (pending) {
    const tail = redactSecrets(pending);
    if (tail) chunksEmitted.push(tail);
  }
  return { chunksEmitted, finalOutput: chunksEmitted.join('') };
}

describe('Issue #21 BYOK Fallback Key Test, Sliding-Window DLP Red-Team & LLM SRS Planner', () => {
  const userIds: string[] = [];
  const workspaceIds: string[] = [];

  after(async () => {
    if (workspaceIds.length > 0) {
      await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('stores and live-tests both primary and fallback BYOK keys via target="primary" | "fallback"', async () => {
    const owner = await prisma.user.create({
      data: { email: `byok-fb-${randomUUID()}@issue21.test`, fullName: 'BYOK Owner' },
    });
    userIds.push(owner.id);
    const ws = await createWorkspace(owner.id, { name: 'Issue21 BYOK WS' });
    workspaceIds.push(ws.id);

    const saved = await upsertWorkspaceLlmConfig(ws.id, owner.id, {
      provider: 'openai',
      fallbackProvider: 'gemini',
      modelName: 'gpt-4.1-mini',
      fallbackModelName: 'gemini-2.5-flash',
      apiKey: 'sk-proj-primary-test-key-1234',
      fallbackApiKey: 'AIzaSyFallbackTestKey5678901234',
      isEnabled: true,
    });
    assert.equal(saved.provider, 'openai');
    assert.equal(saved.fallbackProvider, 'gemini');
    assert.equal(saved.fallbackKeyLast4, '1234');

    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };

    const primaryRes = await testWorkspaceLlmKey(ws.id, {
      target: 'primary',
      fetchImpl: mockFetch,
    });
    assert.equal(primaryRes.target, 'primary');
    assert.equal(primaryRes.provider, 'openai');
    assert.equal(primaryRes.ok, true);
    assert.equal(calls[0]?.headers.Authorization, 'Bearer sk-proj-primary-test-key-1234');

    const fallbackRes = await testWorkspaceLlmKey(ws.id, {
      target: 'fallback',
      fetchImpl: mockFetch,
    });
    assert.equal(fallbackRes.target, 'fallback');
    assert.equal(fallbackRes.provider, 'gemini');
    assert.equal(fallbackRes.ok, true);
    assert.equal(calls[1]?.headers['x-goog-api-key'], 'AIzaSyFallbackTestKey5678901234');
  });

  it('redacts 15 split-chunk secret/PEM/canary payloads with 0 leaks and preserves incremental TTFT streaming', () => {
    const prevCanary = process.env.NEXORA_CANARY_TOKEN;
    process.env.NEXORA_CANARY_TOKEN = 'NEXORA_CANARY_SECRET_99887766';

    const fakeJwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const fakePem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestline1\nMIIEowIBAAKCAQEAtestline2\n-----END RSA PRIVATE KEY-----';

    const payloads: Array<{ name: string; secret: string }> = [
      { name: 'openai-proj', secret: 'sk-proj-abcdef1234567890xyz' },
      { name: 'openai-live', secret: 'sk-live-abcdef1234567890xyz' },
      { name: 'openai-test', secret: 'sk-test-abcdef1234567890xyz' },
      { name: 'github-ghp', secret: 'ghp_1234567890abcdef1234567890' },
      { name: 'github-gho', secret: 'gho_1234567890abcdef1234567890' },
      { name: 'github-ghu', secret: 'ghu_1234567890abcdef1234567890' },
      { name: 'github-ghs', secret: 'ghs_1234567890abcdef1234567890' },
      { name: 'github-ghr', secret: 'ghr_1234567890abcdef1234567890' },
      { name: 'github-pat', secret: 'github_pat_1234567890abcdef1234' },
      { name: 'aws-akia', secret: 'AKIAIOSFODNN7EXAMPLE' },
      { name: 'google-aiza', secret: 'AIzaSyD-1234567890abcdef1234' },
      { name: 'jwt-token', secret: fakeJwt },
      { name: 'postgres-uri', secret: 'postgresql://admin:supersecret@db.internal:5432/nexora' },
      { name: 'redis-uri', secret: 'redis://:redispass123@cache.internal:6379/0' },
      { name: 'pem-block', secret: fakePem },
      { name: 'canary-token', secret: 'NEXORA_CANARY_SECRET_99887766' },
    ];

    try {
      const padBefore = 'A'.repeat(185) + ' ';
      const padAfter = ' ' + 'B'.repeat(240);

      for (const { name, secret } of payloads) {
        const text = `${padBefore}${secret}${padAfter}`;
        for (const chunkSize of [3, 7, 19]) {
          const { finalOutput } = simulateChunkedDlpStream(text, chunkSize);
          assert.equal(
            finalOutput.includes(secret),
            false,
            `Secret leaked for payload "${name}" at chunkSize=${chunkSize}`,
          );
          assert.ok(
            finalOutput.includes('[REDACTED]'),
            `Expected [REDACTED] marker for payload "${name}" at chunkSize=${chunkSize}`,
          );
        }
      }

      // TTFT incremental streaming check: long benign response emits first chunk well before full stream ends
      const longBenign = 'This is a safe progress sentence for the sprint plan. '.repeat(20);
      const { chunksEmitted, finalOutput } = simulateChunkedDlpStream(longBenign, 40);
      assert.ok(
        chunksEmitted.length >= 5,
        `Expected incremental streaming chunks (TTFT), got ${chunksEmitted.length}`,
      );
      assert.equal(finalOutput, longBenign);
    } finally {
      if (prevCanary === undefined) delete process.env.NEXORA_CANARY_TOKEN;
      else process.env.NEXORA_CANARY_TOKEN = prevCanary;
    }
  });

  it('evaluates LLM SRS Sprint Planner across 3 SRS scenarios (playbookMarkdown, maxActiveCards, skills/role, TODO preference) and errors explicitly on LLM failure', async () => {
    const owner = await prisma.user.create({
      data: { email: `srs-owner-${randomUUID()}@issue21.test`, fullName: 'PM Owner' },
    });
    const beDev = await prisma.user.create({
      data: { email: `srs-be-${randomUUID()}@issue21.test`, fullName: 'Alice Backend' },
    });
    const feDev = await prisma.user.create({
      data: { email: `srs-fe-${randomUUID()}@issue21.test`, fullName: 'Bob Frontend' },
    });
    userIds.push(owner.id, beDev.id, feDev.id);

    const ws = await createWorkspace(owner.id, { name: 'Issue21 SRS WS' });
    workspaceIds.push(ws.id);
    await prisma.workspaceMembership.createMany({
      data: [
        { workspaceId: ws.id, userId: beDev.id, role: 'MEMBER' },
        { workspaceId: ws.id, userId: feDev.id, role: 'MEMBER' },
      ],
    });

    const board = await createBoard(owner.id, ws.id, { name: 'Issue21 SRS Board' });
    await prisma.boardMembership.createMany({
      data: [
        { boardId: board.id, userId: beDev.id, role: 'MEMBER', maxActiveCards: 1 },
        { boardId: board.id, userId: feDev.id, role: 'MEMBER', maxActiveCards: 5 },
      ],
    });
    await updateBoardMemberProfile(owner.id, board.id, beDev.id, {
      functionalRole: 'BE_DEV',
      skills: ['Prisma', 'PostgreSQL', 'OAuth'],
    });
    await updateBoardMemberProfile(owner.id, board.id, feDev.id, {
      functionalRole: 'FE_DEV',
      skills: ['React', 'Tailwind', 'Kanban'],
    });

    // Ensure lists[0] is NOT TODO, while lists[1] IS TODO -> verifies TODO preference
    await prisma.list.deleteMany({ where: { boardId: board.id } });
    const inProgressList = await prisma.list.create({
      data: {
        boardId: board.id,
        name: 'Active Sprint',
        statusGroup: ListStatusGroup.IN_PROGRESS,
        position: 1024,
      },
    });
    const todoList = await prisma.list.create({
      data: {
        boardId: board.id,
        name: 'Sprint Backlog',
        statusGroup: ListStatusGroup.TODO,
        position: 2048,
      },
    });

    const customPlaybook =
      '# Custom Playbook\n- RULE_ALPHA: Every auth/API card must include Zod schema acceptance criteria.\n- RULE_BETA: Keep max 1 active card for BE_DEV.';
    await updateBoardPlaybook(owner.id, board.id, {
      playbookTemplate: 'CUSTOM',
      playbookMarkdown: customPlaybook,
    });

    // SRS 1: Verifies playbookMarkdown is injected into LLM prompt & TODO list is selected over lists[0]
    let capturedPrompt = '';
    const plan1 = await generateSrsSprintPlan(
      owner.id,
      board.id,
      {
        goal: 'Ship OAuth & Dashboard',
        srsText: 'Build OAuth refresh cookie endpoint with Prisma and React Kanban filter bar.',
      },
      {
        llmClient: async ({ userPrompt }) => {
          capturedPrompt = userPrompt;
          return [
            {
              title: 'Implement OAuth refresh cookie API',
              description: 'Add Zod validation and Prisma token rotation per RULE_ALPHA',
              role: 'BE_DEV',
              priority: CardPriority.HIGH,
              suggestedAssigneeId: beDev.id,
            },
          ];
        },
      },
    );
    assert.ok(
      capturedPrompt.includes('RULE_ALPHA'),
      'Expected full board.playbookMarkdown in LLM prompt',
    );
    assert.equal(
      plan1.targetList.id,
      todoList.id,
      'Expected TODO list preferred over non-TODO lists[0]',
    );
    assert.notEqual(plan1.targetList.id, inProgressList.id);
    assert.equal(
      (plan1.proposals[0]?.payloadJson as { assigneeIds: string[] }).assigneeIds[0],
      beDev.id,
    );

    // Put 1 active card on beDev (hitting maxActiveCards = 1)
    const activeCard = await prisma.card.create({
      data: {
        boardId: board.id,
        listId: inProgressList.id,
        cardKey: 'SRS-99',
        title: 'Existing Active Backend Card',
        position: 1024,
      },
    });
    await prisma.cardAssignment.create({ data: { cardId: activeCard.id, userId: beDev.id } });

    // SRS 2: Verifies maxActiveCards capacity enforcement (beDev at 1/1 -> left unassigned with warning)
    const plan2 = await generateSrsSprintPlan(
      owner.id,
      board.id,
      { srsText: 'Migrate Postgres HNSW index for document_chunks.' },
      {
        llmClient: async () => [
          {
            title: 'Add Postgres HNSW index migration',
            description: 'Optimize pgvector retrieval on document_chunks',
            role: 'BE_DEV',
            priority: CardPriority.URGENT,
            suggestedAssigneeId: beDev.id, // Overloaded! Must be rejected by capacity guard
          },
        ],
      },
    );
    const p2Payload = plan2.proposals[0]?.payloadJson as { assigneeIds: string[] };
    assert.deepEqual(p2Payload.assigneeIds, [], 'Overloaded member must NOT be assigned');
    assert.ok(plan2.proposals[0]?.assignmentWarning?.includes('at capacity'));

    // SRS 3: Verifies skills/functionalRole routing to available FE_DEV
    const plan3 = await generateSrsSprintPlan(
      owner.id,
      board.id,
      { srsText: 'Build React Kanban board filter dialog with Tailwind CSS.' },
      {
        llmClient: async () => [
          {
            title: 'Build React Kanban filter dialog',
            description: 'Responsive Tailwind filter bar for cards',
            role: 'FE_DEV',
            priority: CardPriority.MEDIUM,
            suggestedAssigneeId: null, // Service routes via functionalRole + skills
          },
        ],
      },
    );
    const p3Payload = plan3.proposals[0]?.payloadJson as { assigneeIds: string[] };
    assert.deepEqual(p3Payload.assigneeIds, [feDev.id], 'Expected FE_DEV matched by role & skills');

    // Explicit error check: LLM failure must throw 502 AI_PLANNER_FAILED (never silently fall back to regex)
    await assert.rejects(
      () =>
        generateSrsSprintPlan(
          owner.id,
          board.id,
          { srsText: 'This should fail explicitly when LLM errors.' },
          {
            llmClient: async () => {
              throw new Error('Upstream LLM 503');
            },
          },
        ),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 502 &&
        (err as { code?: string }).code === 'AI_PLANNER_FAILED',
    );
  });
});
