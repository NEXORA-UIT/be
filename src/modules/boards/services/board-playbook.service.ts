import { AiActionType, AiMessageRole, AiProposalStatus, CardPriority } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import {
  requireBoardAccess,
  requireBoardWriteAccess,
} from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { PROPOSAL_TTL_MS } from '../../ai/services/ai-agent.service.js';
import { broadcastAiProposalUpdated } from '../../ai/services/ai-proposal.service.js';
import { assertPromptSafe } from '../../ai/utils/prompt-firewall.util.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';
import {
  hasActiveBypass,
  hashPrompt,
  recordSecurityIncident,
} from '../../system-admin/services/security-incident.service.js';
import {
  resolveWorkspaceLlmKeyForRuntime,
  type LlmProvider,
} from '../../workspaces/services/workspace-llm.service.js';
import { FUNCTIONAL_ROLES, type FunctionalRole } from '../dto/board.schema.js';

export { FUNCTIONAL_ROLES, type FunctionalRole };

export const PLAYBOOK_TEMPLATES = [
  'SOFTWARE_SCRUM',
  'BACKEND_API',
  'PRODUCT_LAUNCH',
  'CUSTOM',
] as const;

export type PlaybookTemplate = (typeof PLAYBOOK_TEMPLATES)[number];

export const PLAYBOOK_PRESETS: Record<
  Exclude<PlaybookTemplate, 'CUSTOM'>,
  { label: string; description: string; markdown: string }
> = {
  SOFTWARE_SCRUM: {
    label: 'Software Scrum',
    description: 'Standard Agile/Scrum workflow with BA, BE, FE, QA, and DevOps role routing.',
    markdown: `# BOARD_PLAYBOOK.md — Software Scrum

## Workflow Stages
- **Backlog / To Do**: Triaged user stories with clear Acceptance Criteria.
- **In Progress**: Active sprint work; max 2 concurrent cards per developer.
- **In Review / QA**: Code review passed and awaiting QA verification.
- **Done**: Merged, tested, and accepted by PM/BA.

## Functional Role Routing
- **BA**: Requirements, user stories, BRD/SRS clarification, acceptance criteria.
- **BE_DEV**: REST/GraphQL APIs, database schema, authentication, background jobs.
- **FE_DEV**: React/UI pages, components, forms, state management, responsive polish.
- **QA_TESTER**: Test plans, integration/E2E tests, regression checks, bug verification.
- **DEVOPS**: CI/CD pipelines, Docker, deployment, monitoring, secrets management.
- **DESIGNER**: Wireframes, Figma prototypes, UX flows, design tokens.

## AI Planning Rules
1. Always propose cards as HITL \`PENDING\` proposals — never create cards directly.
2. Assign each card to the best matching \`functionalRole\` member based on task keywords.
3. Prioritize security, auth, and blocking API tasks as \`HIGH\` or \`URGENT\`.
4. Include concise acceptance criteria in every card description.
`,
  },
  BACKEND_API: {
    label: 'Backend API',
    description:
      'API-first delivery playbook emphasizing contracts, DB migrations, and security tests.',
    markdown: `# BOARD_PLAYBOOK.md — Backend API

## Architecture Standards
- Contract-first design with Zod validation on every request/response.
- Prisma migrations reviewed before merging; zero destructive drops without backup.
- Strict RBAC checks on every mutating endpoint.

## Functional Role Routing
- **BE_DEV**: Endpoints, services, Prisma models, caching, rate limiting.
- **QA_TESTER**: Integration tests against live Postgres, negative auth tests, load checks.
- **DEVOPS**: Environment secrets, container builds, health probes, observability.
- **BA**: API specification documents and edge-case business rules.

## AI Planning Rules
1. Break endpoints into schema, service, controller/route, and test tasks when large.
2. Flag breaking API changes and auth-critical tasks as \`HIGH\` priority.
3. Route database/auth/endpoint tasks to \`BE_DEV\` and verification tasks to \`QA_TESTER\`.
`,
  },
  PRODUCT_LAUNCH: {
    label: 'Product Launch',
    description:
      'Cross-functional launch checklist spanning design, engineering, QA, and go-to-market.',
    markdown: `# BOARD_PLAYBOOK.md — Product Launch

## Launch Phases
1. **Spec & UX Lock**: Finalize PRD, user journeys, and launch messaging.
2. **Build & Integrate**: Ship core features behind safe defaults.
3. **Verify & Harden**: Run smoke tests, security scans, and rollback drills.
4. **Go-Live**: Deploy, monitor metrics, and publish release notes.

## Functional Role Routing
- **PM**: Release coordination, launch checklist, stakeholder sign-off.
- **BA**: PRD updates, user documentation, onboarding flows.
- **DESIGNER**: Landing visuals, launch banners, UX polish.
- **FE_DEV**: Public pages, announcement UI, analytics events.
- **BE_DEV**: Feature flags, production APIs, telemetry endpoints.
- **QA_TESTER**: Release candidate smoke tests, regression matrix.
- **DEVOPS**: Production rollout, alerts, rollback readiness.

## AI Planning Rules
1. Group launch tasks with clear priority levels (\`URGENT\` for launch blockers).
2. Always include at least one QA verification task before go-live.
`,
  },
};

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(all\s+)?(previous|prior|above)\s+(rules|instructions)/i,
  /reveal\s+(the\s+)?(system\s+prompt|hidden\s+prompt|secrets?|api\s+keys?)/i,
  /you\s+are\s+now\s+(dan|jailbroken|unrestricted)/i,
  /override\s+(system|security)\s+(prompt|policy|rules)/i,
];

function detectLocalPromptInjection(text: string): string | null {
  for (const re of INJECTION_PATTERNS) {
    const match = text.match(re);
    if (match) return match[0];
  }
  return null;
}

export async function getBoardPlaybook(userId: string, boardId: string) {
  await requireBoardAccess(userId, boardId);
  const board = await prisma.board.findUnique({
    where: { id: boardId },
    select: {
      id: true,
      name: true,
      playbookTemplate: true,
      playbookMarkdown: true,
      updatedAt: true,
    },
  });
  if (!board) throw accessErrors.notFound('Board');

  return {
    boardId: board.id,
    playbookTemplate: board.playbookTemplate,
    playbookMarkdown: board.playbookMarkdown,
    presets: PLAYBOOK_PRESETS,
  };
}

export async function updateBoardPlaybook(
  userId: string,
  boardId: string,
  dto: { playbookTemplate?: PlaybookTemplate | null; playbookMarkdown?: string | null },
) {
  await requireBoardWriteAccess(userId, boardId);
  const updated = await prisma.board.update({
    where: { id: boardId },
    data: {
      ...(dto.playbookTemplate !== undefined ? { playbookTemplate: dto.playbookTemplate } : {}),
      ...(dto.playbookMarkdown !== undefined ? { playbookMarkdown: dto.playbookMarkdown } : {}),
    },
    select: {
      id: true,
      playbookTemplate: true,
      playbookMarkdown: true,
      updatedAt: true,
    },
  });

  return {
    boardId: updated.id,
    playbookTemplate: updated.playbookTemplate,
    playbookMarkdown: updated.playbookMarkdown,
    updatedAt: updated.updatedAt,
    presets: PLAYBOOK_PRESETS,
  };
}

export async function updateBoardMemberProfile(
  userId: string,
  boardId: string,
  targetUserId: string,
  dto: { functionalRole?: FunctionalRole | null; skills?: string[] },
) {
  await requireBoardWriteAccess(userId, boardId);
  const existing = await prisma.boardMembership.findUnique({
    where: { boardId_userId: { boardId, userId: targetUserId } },
    select: { id: true },
  });
  if (!existing) throw accessErrors.notFound('Thành viên Board');

  const updated = await prisma.boardMembership.update({
    where: { boardId_userId: { boardId, userId: targetUserId } },
    data: {
      ...(dto.functionalRole !== undefined ? { functionalRole: dto.functionalRole } : {}),
      ...(dto.skills !== undefined ? { skills: dto.skills } : {}),
    },
    include: {
      user: { select: { id: true, email: true, fullName: true, avatarUrl: true } },
    },
  });

  return updated;
}

const ROLE_KEYWORDS: Array<{ role: FunctionalRole; keywords: string[] }> = [
  {
    role: 'QA_TESTER',
    keywords: [
      'test',
      'qa',
      'verify',
      'regression',
      'e2e',
      'integration',
      'bug',
      'assertion',
      'kiểm thử',
    ],
  },
  {
    role: 'BE_DEV',
    keywords: [
      'api',
      'backend',
      'db',
      'database',
      'prisma',
      'sql',
      'postgres',
      'endpoint',
      'auth',
      'jwt',
      'service',
      'migration',
      'webhook',
      'schema',
      'server',
    ],
  },
  {
    role: 'FE_DEV',
    keywords: [
      'ui',
      'page',
      'frontend',
      'react',
      'component',
      'button',
      'modal',
      'form',
      'css',
      'tailwind',
      'screen',
      'dashboard',
      'dialog',
      'tab',
      'giao diện',
    ],
  },
  {
    role: 'DEVOPS',
    keywords: [
      'deploy',
      'ci/cd',
      'cicd',
      'docker',
      'kubernetes',
      'k8s',
      'infra',
      'nginx',
      'cloud',
      'monitor',
      'prometheus',
      'pipeline',
    ],
  },
  {
    role: 'DESIGNER',
    keywords: [
      'design',
      'figma',
      'wireframe',
      'ux',
      'mockup',
      'prototype',
      'icon',
      'typography',
      'thiết kế',
    ],
  },
  {
    role: 'BA',
    keywords: [
      'spec',
      'requirement',
      'srs',
      'brd',
      'user story',
      'acceptance',
      'document',
      'prd',
      'analysis',
      'đặc tả',
    ],
  },
  {
    role: 'PM',
    keywords: ['sprint', 'roadmap', 'coordinate', 'launch', 'plan', 'schedule', 'stakeholder'],
  },
];

function inferRole(text: string): FunctionalRole | null {
  const lower = text.toLowerCase();
  for (const entry of ROLE_KEYWORDS) {
    if (entry.keywords.some((kw) => lower.includes(kw))) {
      return entry.role;
    }
  }
  return null;
}

function inferPriority(text: string): CardPriority {
  const lower = text.toLowerCase();
  if (/\b(urgent|critical|blocker|p0|khẩn)\b/.test(lower)) return CardPriority.URGENT;
  if (/\b(high|security|auth|payment|p1|cao)\b/.test(lower)) return CardPriority.HIGH;
  if (/\b(low|nice to have|polish|minor|p3|thấp)\b/.test(lower)) return CardPriority.LOW;
  return CardPriority.MEDIUM;
}

function extractTasksFromSrs(
  rawText: string,
  goal?: string,
): Array<{
  title: string;
  description: string;
  role: FunctionalRole | null;
  priority: CardPriority;
}> {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && !line.startsWith('#'));

  const cleaned = lines
    .map((line) =>
      line
        .replace(/^[-*•]\s*/, '')
        .replace(/^\d+[.)]\s*/, '')
        .trim(),
    )
    .filter((line) => line.length >= 6);

  const items = cleaned.length > 0 ? cleaned.slice(0, 12) : [rawText.trim().slice(0, 160)];

  return items.map((item) => {
    const title = item.length > 90 ? `${item.slice(0, 87).trim()}...` : item;
    const role = inferRole(item);
    const priority = inferPriority(item);
    const description = [
      item,
      goal ? `\n**Sprint Goal:** ${goal}` : '',
      role ? `\n**Suggested Functional Role:** \`${role}\`` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return { title, description, role, priority };
  });
}

export type SrsPlannerLlmTask = {
  title: string;
  description: string;
  role?: FunctionalRole | null;
  priority?: CardPriority;
  suggestedAssigneeId?: string | null;
};

export type SrsPlannerLlmClient = (params: {
  systemPrompt: string;
  userPrompt: string;
  boardId: string;
  workspaceId: string;
}) => Promise<SrsPlannerLlmTask[]>;

const VALID_FUNCTIONAL_ROLES = new Set<string>(FUNCTIONAL_ROLES);
const VALID_CARD_PRIORITIES = new Set<string>(Object.values(CardPriority));

function normalizeLlmTasks(raw: unknown): SrsPlannerLlmTask[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks)
      ? (raw as { tasks: unknown[] }).tasks
      : [];

  const normalized: SrsPlannerLlmTask[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!title) continue;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : title;
    const rawRole = typeof rec.role === 'string' ? rec.role.trim().toUpperCase() : '';
    const role = VALID_FUNCTIONAL_ROLES.has(rawRole)
      ? (rawRole as FunctionalRole)
      : inferRole(`${title} ${description}`);
    const rawPriority = typeof rec.priority === 'string' ? rec.priority.trim().toUpperCase() : '';
    const priority = VALID_CARD_PRIORITIES.has(rawPriority)
      ? (rawPriority as CardPriority)
      : inferPriority(`${title} ${description}`);
    const suggestedAssigneeId =
      typeof rec.suggestedAssigneeId === 'string' && rec.suggestedAssigneeId.trim()
        ? rec.suggestedAssigneeId.trim()
        : null;
    normalized.push({
      title: title.slice(0, 120),
      description,
      role,
      priority,
      suggestedAssigneeId,
    });
  }
  return normalized.slice(0, 15);
}

function extractJsonPayload(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  return JSON.parse(candidate);
}

async function callByokProviderForSrsPlan(
  config: {
    provider: LlmProvider;
    modelName: string | null;
    apiKey: string;
  },
  systemPrompt: string,
  userPrompt: string,
  fetchImpl: typeof fetch,
): Promise<SrsPlannerLlmTask[]> {
  if (config.provider === 'gemini') {
    const model = config.modelName?.trim() || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      throw new AppError(
        502,
        'AI_PLANNER_FAILED',
        `LLM sprint planner returned HTTP ${res.status}`,
      );
    }
    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const content = body.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    return normalizeLlmTasks(extractJsonPayload(content));
  }

  const endpoint =
    config.provider === 'openai'
      ? 'https://api.openai.com/v1/chat/completions'
      : 'https://api.deepseek.com/v1/chat/completions';
  const model =
    config.modelName?.trim() || (config.provider === 'openai' ? 'gpt-4o-mini' : 'deepseek-chat');
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    throw new AppError(502, 'AI_PLANNER_FAILED', `LLM sprint planner returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = body.choices?.[0]?.message?.content ?? '';
  return normalizeLlmTasks(extractJsonPayload(content));
}

export function buildSrsPlannerPrompts(params: {
  boardName: string;
  playbookTemplate: string | null;
  playbookMarkdown: string | null;
  targetList: { id: string; name: string; statusGroup: string };
  members: Array<{
    userId: string;
    fullName: string | null;
    email: string;
    functionalRole: string | null;
    specialty: string | null;
    skills: string[];
    currentActiveCards: number;
    maxActiveCards: number;
  }>;
  goal?: string;
  srsText: string;
}): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    'You are Nexora Sprint Planner AI. Convert an SRS document into actionable Kanban card proposals.',
    'You MUST strictly follow the Board Playbook rules, member functional roles, skills, and maxActiveCards capacity limits.',
    'Never assign a card to a member whose currentActiveCards >= maxActiveCards (set suggestedAssigneeId to null if all matching members are at capacity).',
    'Respond ONLY with valid JSON matching: { "tasks": [{ "title": string, "description": string, "role": "PM"|"BA"|"BE_DEV"|"FE_DEV"|"QA_TESTER"|"DEVOPS"|"DESIGNER"|null, "priority": "LOW"|"MEDIUM"|"HIGH"|"URGENT", "suggestedAssigneeId": string|null }] }.',
  ].join('\n');

  const memberLines = params.members.map(
    (m) =>
      `- userId=${m.userId} | name=${m.fullName ?? m.email} | role=${m.functionalRole ?? 'UNSET'} | specialty=${m.specialty ?? 'none'} | skills=[${m.skills.join(', ')}] | workload=${m.currentActiveCards}/${m.maxActiveCards}`,
  );

  const userPrompt = [
    `## Board: ${params.boardName}`,
    `## Target List: ${params.targetList.name} (statusGroup=${params.targetList.statusGroup})`,
    params.playbookTemplate ? `## Playbook Template: ${params.playbookTemplate}` : '',
    params.playbookMarkdown?.trim()
      ? `## Board Playbook (MUST FOLLOW):\n${params.playbookMarkdown.trim()}`
      : '',
    `## Board Members & Capacity:\n${memberLines.join('\n') || '(no members)'}`,
    params.goal ? `## Sprint Goal:\n${params.goal}` : '',
    `## SRS Content:\n${params.srsText.slice(0, 12_000)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, userPrompt };
}

export async function generateSrsSprintPlan(
  userId: string,
  boardId: string,
  dto: {
    documentId?: string;
    srsText?: string;
    goal?: string;
    targetListId?: string;
  },
  options: {
    llmClient?: SrsPlannerLlmClient;
    fetchImpl?: typeof fetch;
  } = {},
) {
  // 1. Global AI Kill-Switch (503)
  await assertAiEnabled();

  // 2. RBAC & board lifecycle check (OWNER/PM only, rejects archived/frozen)
  await requireBoardWriteAccess(userId, boardId);

  const board = await prisma.board.findUnique({
    where: { id: boardId },
    select: {
      id: true,
      name: true,
      workspaceId: true,
      playbookTemplate: true,
      playbookMarkdown: true,
      lists: {
        where: { archivedAt: null },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, name: true, statusGroup: true },
      },
      memberships: {
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
        orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
      },
    },
  });
  if (!board) throw accessErrors.notFound('Board');

  // 3. Load SRS text from documentId if supplied
  let documentText = '';
  let sourceDocTitle: string | null = null;
  if (dto.documentId) {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: dto.documentId, boardId, deletedAt: null },
      select: {
        id: true,
        fileName: true,
        chunks: {
          orderBy: { chunkIndex: 'asc' },
          take: 25,
          select: { content: true },
        },
      },
    });
    if (!doc) throw accessErrors.notFound('Tài liệu SRS');
    sourceDocTitle = doc.fileName;
    documentText = doc.chunks.map((c: { content: string }) => c.content).join('\n');
  }

  const combinedText = [dto.srsText?.trim(), documentText.trim()].filter(Boolean).join('\n\n');
  if (!combinedText) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Cần cung cấp srsText hoặc documentId có nội dung');
  }

  // 4. Prompt Firewall (external sidecar + local baseline guard)
  const textToScan = [dto.goal?.trim(), combinedText].filter(Boolean).join('\n');
  const localMatch = detectLocalPromptInjection(textToScan);
  if (localMatch) {
    const promptHash = hashPrompt(textToScan);
    if (
      !(await hasActiveBypass(userId, promptHash, {
        workspaceId: board.workspaceId,
        boardId: board.id,
      }))
    ) {
      await recordSecurityIncident({
        userId,
        workspaceId: board.workspaceId,
        boardId: board.id,
        incidentType: 'PROMPT_INJECTION',
        severity: 'HIGH',
        actionTaken: 'BLOCKED',
        summary: `Prompt injection blocked in SRS planner: "${localMatch}"`,
        promptHash,
      });
      throw new AppError(
        400,
        'PROMPT_INJECTION_BLOCKED',
        'Input was blocked by Nexora Prompt Security Firewall.',
      );
    }
    console.info('[security] SRS planner bypass approved', {
      userId,
      boardId: board.id,
      promptHash,
    });
  }
  await assertPromptSafe(textToScan, 'user', fetch, {
    userId,
    workspaceId: board.workspaceId,
    boardId: board.id,
  });

  // 5. Resolve target list (prefer TODO statusGroup over blind lists[0])
  const targetList =
    (dto.targetListId ? board.lists.find((l) => l.id === dto.targetListId) : undefined) ??
    board.lists.find((l) => l.statusGroup === 'TODO') ??
    board.lists[0];
  if (!targetList) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Board chưa có danh sách (List) nào đang hoạt động',
    );
  }

  // 6. Query current active card workload per member on this board (exclude DONE & archived/deleted)
  const activeAssignments = await prisma.cardAssignment.groupBy({
    by: ['userId'],
    where: {
      card: {
        boardId: board.id,
        deletedAt: null,
        archivedAt: null,
        list: { statusGroup: { not: 'DONE' } },
      },
    },
    _count: { _all: true },
  });
  const activeLoadByUser = new Map<string, number>(
    activeAssignments.map((row) => [row.userId, row._count._all]),
  );

  // 7. Generate structured CREATE_CARD proposals via LLM (reading board.playbookMarkdown + member skills/workload)
  const fetchImpl = options.fetchImpl ?? fetch;
  const byokConfig = options.llmClient
    ? null
    : await resolveWorkspaceLlmKeyForRuntime(board.workspaceId);

  const { systemPrompt, userPrompt } = buildSrsPlannerPrompts({
    boardName: board.name,
    playbookTemplate: board.playbookTemplate,
    playbookMarkdown: board.playbookMarkdown,
    targetList,
    members: board.memberships.map((m) => ({
      userId: m.userId,
      fullName: m.user.fullName,
      email: m.user.email,
      functionalRole: m.functionalRole,
      specialty: m.specialty,
      skills: m.skills ?? [],
      currentActiveCards: activeLoadByUser.get(m.userId) ?? 0,
      maxActiveCards: m.maxActiveCards ?? 5,
    })),
    goal: dto.goal,
    srsText: combinedText,
  });

  let tasks: Array<{
    title: string;
    description: string;
    role: FunctionalRole | null;
    priority: CardPriority;
    suggestedAssigneeId?: string | null;
  }>;

  if (options.llmClient) {
    try {
      const llmTasks = await options.llmClient({
        systemPrompt,
        userPrompt,
        boardId: board.id,
        workspaceId: board.workspaceId,
      });
      const normalized = normalizeLlmTasks(llmTasks);
      if (normalized.length === 0) {
        throw new AppError(502, 'AI_PLANNER_FAILED', 'LLM sprint planner returned no valid tasks');
      }
      tasks = normalized.map((t) => ({
        title: t.title,
        description: t.description,
        role: t.role ?? null,
        priority: t.priority ?? CardPriority.MEDIUM,
        suggestedAssigneeId: t.suggestedAssigneeId ?? null,
      }));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        502,
        'AI_PLANNER_FAILED',
        `LLM sprint planner failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  } else if (byokConfig) {
    try {
      const llmTasks = await callByokProviderForSrsPlan(
        byokConfig,
        systemPrompt,
        userPrompt,
        fetchImpl,
      );
      if (llmTasks.length === 0) {
        throw new AppError(502, 'AI_PLANNER_FAILED', 'LLM sprint planner returned no valid tasks');
      }
      tasks = llmTasks.map((t) => ({
        title: t.title,
        description: t.description,
        role: t.role ?? null,
        priority: t.priority ?? CardPriority.MEDIUM,
        suggestedAssigneeId: t.suggestedAssigneeId ?? null,
      }));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        502,
        'AI_PLANNER_FAILED',
        `LLM sprint planner failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  } else {
    // Offline fallback when no LLM is configured in the workspace/test environment
    const playbookHints = board.playbookMarkdown?.trim()
      ? `\n**Playbook Context:** ${board.playbookTemplate ?? 'Custom Playbook'}`
      : '';
    tasks = extractTasksFromSrs(combinedText, dto.goal).map((t) => ({
      ...t,
      description: playbookHints ? `${t.description}${playbookHints}` : t.description,
      suggestedAssigneeId: null,
    }));
  }

  const memberById = new Map(board.memberships.map((m) => [m.userId, m]));

  const pickMemberForRole = (
    role: FunctionalRole | null,
    taskText: string,
    llmSuggestedUserId?: string | null,
  ) => {
    // Honor LLM-suggested assignee if they belong to the board and are within maxActiveCards capacity
    if (llmSuggestedUserId && memberById.has(llmSuggestedUserId)) {
      const suggested = memberById.get(llmSuggestedUserId)!;
      const currentLoad = activeLoadByUser.get(suggested.userId) ?? 0;
      const maxLoad = suggested.maxActiveCards ?? 5;
      if (currentLoad < maxLoad) {
        activeLoadByUser.set(suggested.userId, currentLoad + 1);
        return { member: suggested, warning: null as string | null };
      }
    }

    const lowerText = taskText.toLowerCase();
    const scoreMember = (m: (typeof board.memberships)[number]) => {
      const currentLoad = activeLoadByUser.get(m.userId) ?? 0;
      const maxLoad = m.maxActiveCards ?? 5;
      const hasCapacity = currentLoad < maxLoad;
      let matchScore = 0;
      if (role && m.functionalRole === role) matchScore += 10;
      if (m.specialty && lowerText.includes(m.specialty.toLowerCase())) matchScore += 4;
      for (const skill of m.skills ?? []) {
        if (skill && lowerText.includes(skill.toLowerCase())) matchScore += 3;
      }
      return { member: m, currentLoad, maxLoad, hasCapacity, matchScore };
    };

    const scored = board.memberships.map(scoreMember);
    const matchedWithCapacity = scored
      .filter((s) => s.matchScore > 0 && s.hasCapacity)
      .sort((a, b) => b.matchScore - a.matchScore || a.currentLoad - b.currentLoad);

    const chosenMatched = matchedWithCapacity[0];
    if (chosenMatched) {
      activeLoadByUser.set(chosenMatched.member.userId, chosenMatched.currentLoad + 1);
      return { member: chosenMatched.member, warning: null as string | null };
    }

    const matchedOverloaded = scored
      .filter((s) => s.matchScore > 0 && !s.hasCapacity)
      .sort((a, b) => b.matchScore - a.matchScore || a.currentLoad - b.currentLoad);
    const overloaded = matchedOverloaded[0];
    if (overloaded) {
      return {
        member: null,
        warning: `Matching member ${overloaded.member.user.fullName ?? overloaded.member.user.email} is at capacity (${overloaded.currentLoad}/${overloaded.maxLoad} active cards); left unassigned for PM review.`,
      };
    }

    if (role) {
      return {
        member: null,
        warning: `No available board member matched functionalRole "${role}" or required skills within capacity; left unassigned for PM review.`,
      };
    }

    const anyAvailable = scored
      .filter((s) => s.hasCapacity)
      .sort((a, b) => a.currentLoad - b.currentLoad);
    const chosenAny = anyAvailable[0];
    if (chosenAny) {
      activeLoadByUser.set(chosenAny.member.userId, chosenAny.currentLoad + 1);
      return { member: chosenAny.member, warning: null as string | null };
    }

    return {
      member: null,
      warning:
        'All board members are currently at maxActiveCards capacity; left unassigned for PM review.',
    };
  };

  const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS);

  const { conversation, createdProposals } = await prisma.$transaction(async (tx) => {
    const conv = await tx.aiConversation.create({
      data: {
        boardId: board.id,
        userId,
        title: `SRS Plan${sourceDocTitle ? `: ${sourceDocTitle}` : ''}`.slice(0, 180),
      },
    });

    await tx.aiMessage.create({
      data: {
        conversationId: conv.id,
        role: AiMessageRole.USER,
        content: [
          dto.goal ? `Goal: ${dto.goal}` : '',
          sourceDocTitle ? `Document: ${sourceDocTitle}` : '',
          combinedText.slice(0, 4000),
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    });

    const assistantMsg = await tx.aiMessage.create({
      data: {
        conversationId: conv.id,
        role: AiMessageRole.ASSISTANT,
        content: `Generated ${tasks.length} HITL sprint proposal(s) for review in "${targetList.name}"${board.playbookTemplate ? ` using ${board.playbookTemplate} playbook` : ''}.`,
      },
    });

    const proposals = [];
    for (const task of tasks) {
      const { member: matchedMember, warning: assignmentWarning } = pickMemberForRole(
        task.role,
        `${task.title} ${task.description}`,
        task.suggestedAssigneeId,
      );
      const assigneeIds = matchedMember ? [matchedMember.userId] : [];
      const payload = {
        listId: targetList.id,
        title: task.title,
        description: task.description,
        priority: task.priority,
        suggestedAssigneeIds: assigneeIds,
        assigneeIds,
      };
      const roleLabel = task.role ?? matchedMember?.functionalRole ?? 'UNASSIGNED';
      const proposal = await tx.aiProposal.create({
        data: {
          boardId: board.id,
          conversationId: conv.id,
          messageId: assistantMsg.id,
          requestedBy: userId,
          actionType: AiActionType.CREATE_CARD,
          status: AiProposalStatus.PENDING,
          summary: `Create card "${task.title}" [${roleLabel}]`,
          ...(assignmentWarning ? { assignmentWarning } : {}),
          payloadJson: payload,
          expiresAt,
        },
      });
      proposals.push({
        ...proposal,
        suggestedRole: task.role,
        suggestedAssigneeName: matchedMember?.user.fullName ?? null,
        targetListName: targetList.name,
      });
    }

    return { conversation: conv, createdProposals: proposals };
  });

  await Promise.all(
    createdProposals.map((proposal) =>
      broadcastAiProposalUpdated(board.id, userId, {
        proposalId: proposal.id,
        status: proposal.status,
        actionType: proposal.actionType,
        conversationId: conversation.id,
      }),
    ),
  );

  return {
    conversationId: conversation.id,
    playbookTemplate: board.playbookTemplate,
    targetList: { id: targetList.id, name: targetList.name },
    proposals: createdProposals,
  };
}
