import { AiActionType, AiMessageRole, AiProposalStatus, BoardRole, CardPriority, WorkspaceRole } from '@prisma/client';
import { prisma } from '../../../infrastructure/database/prisma.js';
import { accessErrors } from '../../../shared/authorization/access.errors.js';
import { requireBoardAccess } from '../../../shared/authorization/access.service.js';
import { AppError } from '../../../shared/errors/app.error.js';
import { assertPromptSafe } from '../../ai/utils/prompt-firewall.util.js';
import { assertAiEnabled } from '../../system-admin/middlewares/ai-kill-switch.middleware.js';
import {
  hasActiveBypass,
  hashPrompt,
  recordSecurityIncident,
} from '../../system-admin/services/security-incident.service.js';

export const PLAYBOOK_TEMPLATES = [
  'SOFTWARE_SCRUM',
  'BACKEND_API',
  'PRODUCT_LAUNCH',
  'CUSTOM',
] as const;

export type PlaybookTemplate = (typeof PLAYBOOK_TEMPLATES)[number];

export const FUNCTIONAL_ROLES = [
  'PM',
  'BA',
  'BE_DEV',
  'FE_DEV',
  'QA_TESTER',
  'DEVOPS',
  'DESIGNER',
] as const;

export type FunctionalRole = (typeof FUNCTIONAL_ROLES)[number];

export const PLAYBOOK_PRESETS: Record<Exclude<PlaybookTemplate, 'CUSTOM'>, { label: string; description: string; markdown: string }> = {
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
    description: 'API-first delivery playbook emphasizing contracts, DB migrations, and security tests.',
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
    description: 'Cross-functional launch checklist spanning design, engineering, QA, and go-to-market.',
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

async function requireBoardPmOrOwner(userId: string, boardId: string) {
  const board = await prisma.board.findUnique({
    where: { id: boardId },
    select: { id: true, workspaceId: true, archivedAt: true },
  });
  if (!board) throw accessErrors.notFound('Board');

  const [wsMembership, boardMembership] = await Promise.all([
    prisma.workspaceMembership.findFirst({
      where: { workspaceId: board.workspaceId, userId, endedAt: null },
      select: { role: true },
    }),
    prisma.boardMembership.findUnique({
      where: { boardId_userId: { boardId, userId } },
      select: { role: true },
    }),
  ]);

  const isOwner = wsMembership?.role === WorkspaceRole.OWNER;
  const isPm = boardMembership?.role === BoardRole.PM;
  if (!isOwner && !isPm) {
    throw accessErrors.forbidden();
  }
  return board;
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
  await requireBoardPmOrOwner(userId, boardId);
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
  await requireBoardPmOrOwner(userId, boardId);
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
  { role: 'QA_TESTER', keywords: ['test', 'qa', 'verify', 'regression', 'e2e', 'integration', 'bug', 'assertion', 'kiểm thử'] },
  { role: 'BE_DEV', keywords: ['api', 'backend', 'db', 'database', 'prisma', 'sql', 'postgres', 'endpoint', 'auth', 'jwt', 'service', 'migration', 'webhook', 'schema', 'server'] },
  { role: 'FE_DEV', keywords: ['ui', 'page', 'frontend', 'react', 'component', 'button', 'modal', 'form', 'css', 'tailwind', 'screen', 'dashboard', 'dialog', 'tab', 'giao diện'] },
  { role: 'DEVOPS', keywords: ['deploy', 'ci/cd', 'cicd', 'docker', 'kubernetes', 'k8s', 'infra', 'nginx', 'cloud', 'monitor', 'prometheus', 'pipeline'] },
  { role: 'DESIGNER', keywords: ['design', 'figma', 'wireframe', 'ux', 'mockup', 'prototype', 'icon', 'typography', 'thiết kế'] },
  { role: 'BA', keywords: ['spec', 'requirement', 'srs', 'brd', 'user story', 'acceptance', 'document', 'prd', 'analysis', 'đặc tả'] },
  { role: 'PM', keywords: ['sprint', 'roadmap', 'coordinate', 'launch', 'plan', 'schedule', 'stakeholder'] },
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

function extractTasksFromSrs(rawText: string, goal?: string): Array<{ title: string; description: string; role: FunctionalRole | null; priority: CardPriority }> {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && !line.startsWith('#'));

  const cleaned = lines
    .map((line) => line.replace(/^[-*•]\s*/, '').replace(/^\d+[.)]\s*/, '').trim())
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

export async function generateSrsSprintPlan(
  userId: string,
  boardId: string,
  dto: {
    documentId?: string;
    srsText?: string;
    goal?: string;
    targetListId?: string;
  },
) {
  // 1. Global AI Kill-Switch (503)
  await assertAiEnabled();

  // 2. Access check
  await requireBoardAccess(userId, boardId);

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
    if (!(await hasActiveBypass(userId, promptHash))) {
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

  // 5. Resolve target list
  const targetList =
    (dto.targetListId ? board.lists.find((l) => l.id === dto.targetListId) : undefined) ??
    board.lists[0];
  if (!targetList) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Board chưa có danh sách (List) nào đang hoạt động');
  }

  // 6. Generate structured CREATE_CARD proposals matched to functionalRole
  const tasks = extractTasksFromSrs(combinedText, dto.goal);

  const pickMemberForRole = (role: FunctionalRole | null) => {
    if (role) {
      const exact = board.memberships.find((m) => m.functionalRole === role);
      if (exact) return exact;
    }
    return board.memberships[0] ?? null;
  };

  const conversation = await prisma.aiConversation.create({
    data: {
      boardId: board.id,
      userId,
      title: `SRS Plan${sourceDocTitle ? `: ${sourceDocTitle}` : ''}`.slice(0, 180),
    },
  });

  await prisma.aiMessage.create({
    data: {
      conversationId: conversation.id,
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

  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const createdProposals = [];

  for (const task of tasks) {
    const matchedMember = pickMemberForRole(task.role);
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
    const proposal = await prisma.aiProposal.create({
      data: {
        boardId: board.id,
        conversationId: conversation.id,
        requestedBy: userId,
        actionType: AiActionType.CREATE_CARD,
        status: AiProposalStatus.PENDING,
        summary: `Create card "${task.title}" [${roleLabel}]`,
        payloadJson: payload,
        expiresAt,
      },
    });
    createdProposals.push({
      ...proposal,
      suggestedRole: task.role,
      suggestedAssigneeName: matchedMember?.user.fullName ?? null,
      targetListName: targetList.name,
    });
  }

  await prisma.aiMessage.create({
    data: {
      conversationId: conversation.id,
      role: AiMessageRole.ASSISTANT,
      content: `Generated ${createdProposals.length} HITL sprint proposal(s) for review in "${targetList.name}"${board.playbookTemplate ? ` using ${board.playbookTemplate} playbook` : ''}.`,
    },
  });

  return {
    conversationId: conversation.id,
    playbookTemplate: board.playbookTemplate,
    targetList: { id: targetList.id, name: targetList.name },
    proposals: createdProposals,
  };
}
