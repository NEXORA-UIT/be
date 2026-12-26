import bcrypt from 'bcrypt';
import { PrismaClient, BoardRole, ListStatusGroup, CardPriority, SystemRole, WorkspaceRole } from '@prisma/client';

const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && process.env.ALLOW_DEMO_SEED_IN_PRODUCTION !== 'true') {
  throw new Error(
    '[seed-demo] Refusing to run demo seed in production. Set ALLOW_DEMO_SEED_IN_PRODUCTION=true to explicitly override.',
  );
}

const databaseUrl =
  process.env.DATABASE_URL ||
  (!isProduction && process.env.POSTGRES_PASSWORD
    ? `postgresql://${encodeURIComponent(process.env.POSTGRES_USER ?? 'nexora')}:${encodeURIComponent(process.env.POSTGRES_PASSWORD)}@${process.env.POSTGRES_HOST ?? 'localhost'}:${process.env.POSTGRES_PORT ?? '5432'}/${process.env.POSTGRES_DB ?? 'nexora'}?schema=public`
    : undefined);

if (!databaseUrl) {
  throw new Error('[seed-demo] DATABASE_URL (or POSTGRES_PASSWORD in non-production) is required.');
}

const prisma = new PrismaClient({
  datasources: { db: { url: databaseUrl } },
});

const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? (isProduction ? '' : 'Demo@123456');
if (!DEMO_PASSWORD) {
  throw new Error('[seed-demo] DEMO_PASSWORD is required when running in production.');
}
const WORKSPACE_NAME = 'Nexora Capstone Demo';
const BOARD_NAME = 'Nexora AI Sprint 1';

const PLAYBOOK_MARKDOWN = `# Nexora AI Sprint 1 — Software Scrum Playbook

## 1. Team Roles & Ownership
- **PM** (\`owner@nexora.demo\`): Sprint planning, backlog prioritization, HITL approval of AI proposals.
- **BA** (\`ba@nexora.demo\`): SRS authoring, user stories, acceptance criteria, BPMN workflows.
- **BE_DEV** (\`be@nexora.demo\`): REST API, Prisma schema, PostgreSQL migrations, security controls.
- **FE_DEV** (\`fe@nexora.demo\`): React + TypeScript UI, Tailwind styling, accessibility & responsive layout.
- **QA_TESTER** (\`qa@nexora.demo\`): Playwright E2E tests, integration testing, prompt-injection & RBAC QA.

## 2. Definition of Done (DoD)
1. Code passes \`typecheck\` and relevant unit/integration tests.
2. Security checks pass: no prompt-injection bypass, proper RBAC enforcement, masked secrets.
3. All AI-generated proposals go through Human-in-the-Loop (HITL) review before creating/updating cards.
4. UI renders cleanly with zero console errors.

## 3. Sprint Cadence
- Daily standup: 15 min sync on blockers & dependencies.
- Backlog refinement: AI SRS Planner breaks specs into BE/FE/QA tasks.
- Sprint review: Live demo against \`Nexora AI Sprint 1\` board.
`;

interface SeedMember {
  email: string;
  fullName: string;
  workspaceRole: WorkspaceRole;
  boardRole: BoardRole;
  functionalRole: string;
  specialty: string;
  skills: string[];
  headline: string;
}

const DEMO_MEMBERS: SeedMember[] = [
  {
    email: 'owner@nexora.demo',
    fullName: 'Nexora PM Owner',
    workspaceRole: WorkspaceRole.OWNER,
    boardRole: BoardRole.PM,
    functionalRole: 'PM',
    specialty: 'Agile & Product Delivery',
    skills: ['Agile', 'Architecture', 'Product'],
    headline: 'Product Manager & Workspace Owner',
  },
  {
    email: 'ba@nexora.demo',
    fullName: 'Nexora Business Analyst',
    workspaceRole: WorkspaceRole.MEMBER,
    boardRole: BoardRole.MEMBER,
    functionalRole: 'BA',
    specialty: 'Requirements Engineering',
    skills: ['SRS', 'User Stories', 'BPMN'],
    headline: 'Senior Business Analyst',
  },
  {
    email: 'be@nexora.demo',
    fullName: 'Nexora Backend Engineer',
    workspaceRole: WorkspaceRole.MEMBER,
    boardRole: BoardRole.MEMBER,
    functionalRole: 'BE_DEV',
    specialty: 'API & Security Engineering',
    skills: ['Node.js', 'PostgreSQL', 'Prisma', 'Security'],
    headline: 'Backend Developer',
  },
  {
    email: 'fe@nexora.demo',
    fullName: 'Nexora Frontend Engineer',
    workspaceRole: WorkspaceRole.MEMBER,
    boardRole: BoardRole.MEMBER,
    functionalRole: 'FE_DEV',
    specialty: 'Design Systems & SPA',
    skills: ['React', 'TypeScript', 'Tailwind'],
    headline: 'Frontend Developer',
  },
  {
    email: 'qa@nexora.demo',
    fullName: 'Nexora QA Engineer',
    workspaceRole: WorkspaceRole.MEMBER,
    boardRole: BoardRole.MEMBER,
    functionalRole: 'QA_TESTER',
    specialty: 'E2E & Security QA',
    skills: ['Playwright', 'Integration Testing', 'Security QA'],
    headline: 'QA Automation Engineer',
  },
];

async function upsertUser(params: {
  email: string;
  fullName: string;
  passwordHash: string;
  systemRole?: SystemRole;
  headline?: string;
  skills?: string[];
}) {
  return prisma.user.upsert({
    where: { email: params.email },
    update: {
      fullName: params.fullName,
      headline: params.headline ?? null,
      skills: params.skills ?? [],
    },
    create: {
      email: params.email,
      fullName: params.fullName,
      passwordHash: params.passwordHash,
      systemRole: params.systemRole ?? SystemRole.USER,
      headline: params.headline ?? null,
      skills: params.skills ?? [],
      status: 'ACTIVE',
    },
  });
}

async function main() {
  console.log('[seed-demo] Starting idempotent demo seed...');
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

  // 1. System Admin
  const admin = await upsertUser({
    email: 'admin@nexora.demo',
    fullName: 'Nexora System Admin',
    passwordHash,
    systemRole: SystemRole.SYSTEM_ADMIN,
    headline: 'Platform Security & SOC Administrator',
    skills: ['Security', 'SOC', 'Governance'],
  });
  console.log(`[seed-demo] Admin ready: ${admin.email}`);

  // 2. Demo Members
  const memberUsers = new Map<string, { id: string; email: string }>();
  for (const m of DEMO_MEMBERS) {
    const user = await upsertUser({
      email: m.email,
      fullName: m.fullName,
      passwordHash,
      systemRole: SystemRole.USER,
      headline: m.headline,
      skills: m.skills,
    });
    memberUsers.set(m.email, { id: user.id, email: user.email });
  }
  const ownerUser = memberUsers.get('owner@nexora.demo')!;
  console.log(`[seed-demo] ${DEMO_MEMBERS.length} workspace members ready.`);

  // 3. Workspace
  let workspace = await prisma.workspace.findFirst({
    where: { name: WORKSPACE_NAME, archivedAt: null },
  });
  if (!workspace) {
    workspace = await prisma.workspace.create({
      data: {
        name: WORKSPACE_NAME,
        description: 'Demo workspace showcasing Nexora AI Copilot, BYOK vault, HITL SRS planning, and SOC security telemetry.',
        domainCategory: 'Software Engineering',
      },
    });
  }
  console.log(`[seed-demo] Workspace ready: ${workspace.name} (${workspace.id})`);

  // 4. Workspace Memberships
  for (const m of DEMO_MEMBERS) {
    const user = memberUsers.get(m.email)!;
    await prisma.workspaceMembership.upsert({
      where: {
        workspaceId_userId: { workspaceId: workspace.id, userId: user.id },
      },
      update: { role: m.workspaceRole, endedAt: null },
      create: {
        workspaceId: workspace.id,
        userId: user.id,
        role: m.workspaceRole,
      },
    });
  }

  // 5. Board
  let board = await prisma.board.findFirst({
    where: { workspaceId: workspace.id, name: BOARD_NAME, archivedAt: null },
  });
  if (!board) {
    board = await prisma.board.create({
      data: {
        workspaceId: workspace.id,
        name: BOARD_NAME,
        description: 'AI-assisted sprint board with Software Scrum playbook, RBAC functional roles, and HITL proposals.',
        coverColor: '#2563eb',
        playbookTemplate: 'SOFTWARE_SCRUM',
        playbookMarkdown: PLAYBOOK_MARKDOWN,
      },
    });
  } else {
    board = await prisma.board.update({
      where: { id: board.id },
      data: {
        playbookTemplate: 'SOFTWARE_SCRUM',
        playbookMarkdown: PLAYBOOK_MARKDOWN,
      },
    });
  }
  console.log(`[seed-demo] Board ready: ${board.name} (${board.id})`);

  // 6. Board Memberships with functional roles & skills
  for (const m of DEMO_MEMBERS) {
    const user = memberUsers.get(m.email)!;
    await prisma.boardMembership.upsert({
      where: {
        boardId_userId: { boardId: board.id, userId: user.id },
      },
      update: {
        role: m.boardRole,
        functionalRole: m.functionalRole,
        specialty: m.specialty,
        skills: m.skills,
        maxActiveCards: 5,
      },
      create: {
        boardId: board.id,
        userId: user.id,
        role: m.boardRole,
        appointedBy: m.email === 'owner@nexora.demo' ? null : ownerUser.id,
        appointmentProvenance: m.email === 'owner@nexora.demo' ? 'UNKNOWN' : 'RECORDED',
        functionalRole: m.functionalRole,
        specialty: m.specialty,
        skills: m.skills,
        maxActiveCards: 5,
      },
    });
  }

  // 7. Lists
  const listSpecs: Array<{ name: string; statusGroup: ListStatusGroup; position: number }> = [
    { name: 'Backlog', statusGroup: ListStatusGroup.TODO, position: 1000 },
    { name: 'In Progress', statusGroup: ListStatusGroup.IN_PROGRESS, position: 2000 },
    { name: 'In Review', statusGroup: ListStatusGroup.IN_PROGRESS, position: 3000 },
    { name: 'Done', statusGroup: ListStatusGroup.DONE, position: 4000 },
  ];
  const listsByName = new Map<string, { id: string }>();
  for (const spec of listSpecs) {
    let list = await prisma.list.findFirst({
      where: { boardId: board.id, name: spec.name, archivedAt: null },
    });
    if (!list) {
      list = await prisma.list.create({
        data: {
          boardId: board.id,
          name: spec.name,
          statusGroup: spec.statusGroup,
          position: spec.position,
        },
      });
    }
    listsByName.set(spec.name, { id: list.id });
  }

  // 8. Starter Cards (3 idempotent cards)
  const cardSpecs: Array<{
    cardKey: string;
    listName: string;
    title: string;
    description: string;
    priority: CardPriority;
    assigneeEmail: string;
    position: number;
  }> = [
    {
      cardKey: 'NEX-1',
      listName: 'Backlog',
      title: 'Design BYOK Vault encryption rotation API',
      description: 'Add key-versioned AES-256-GCM encryption rotation endpoint with masked keyLast4 responses.',
      priority: CardPriority.HIGH,
      assigneeEmail: 'be@nexora.demo',
      position: 1000,
    },
    {
      cardKey: 'NEX-2',
      listName: 'In Progress',
      title: 'Build Playbook & SRS AI HITL review modal',
      description: 'Allow PM/BA to submit multi-role SRS specs and approve/reject AI-generated card proposals.',
      priority: CardPriority.HIGH,
      assigneeEmail: 'fe@nexora.demo',
      position: 1000,
    },
    {
      cardKey: 'NEX-3',
      listName: 'In Review',
      title: 'Write Playwright E2E suite for Prompt Firewall',
      description: 'Verify prompt-injection attempts are blocked and logged as SecurityIncident rows in Postgres.',
      priority: CardPriority.MEDIUM,
      assigneeEmail: 'qa@nexora.demo',
      position: 1000,
    },
  ];

  let highestCardNum = board.cardCounter;
  for (const spec of cardSpecs) {
    const existing = await prisma.card.findFirst({
      where: { boardId: board.id, cardKey: spec.cardKey },
    });
    if (!existing) {
      const list = listsByName.get(spec.listName)!;
      const assignee = memberUsers.get(spec.assigneeEmail)!;
      const card = await prisma.card.create({
        data: {
          boardId: board.id,
          listId: list.id,
          cardKey: spec.cardKey,
          title: spec.title,
          description: spec.description,
          priority: spec.priority,
          position: spec.position,
        },
      });
      await prisma.cardAssignment.upsert({
        where: { cardId_userId: { cardId: card.id, userId: assignee.id } },
        update: {},
        create: { cardId: card.id, userId: assignee.id },
      });
    }
    const num = Number.parseInt(spec.cardKey.split('-')[1] ?? '0', 10);
    if (num > highestCardNum) highestCardNum = num;
  }
  if (highestCardNum > board.cardCounter) {
    await prisma.board.update({
      where: { id: board.id },
      data: { cardCounter: highestCardNum },
    });
  }

  // 9. Synthetic SecurityIncident (idempotent)
  const existingIncident = await prisma.securityIncident.findFirst({
    where: {
      workspaceId: workspace.id,
      boardId: board.id,
      isSynthetic: true,
      summary: 'Synthetic demo drill: blocked prompt-injection probe in SRS Planner.',
    },
  });
  if (!existingIncident) {
    await prisma.securityIncident.create({
      data: {
        userId: memberUsers.get('qa@nexora.demo')!.id,
        workspaceId: workspace.id,
        boardId: board.id,
        incidentType: 'PROMPT_INJECTION',
        severity: 'HIGH',
        actionTaken: 'BLOCKED',
        summary: 'Synthetic demo drill: blocked prompt-injection probe in SRS Planner.',
        isSynthetic: true,
      },
    });
  }

  // 10. 2 AiUsageLog entries (idempotent count check scoped to demo workspace/board)
  const existingUsageCount = await prisma.aiUsageLog.count({
    where: { workspaceId: workspace.id, boardId: board.id },
  });
  if (existingUsageCount < 2) {
    const entriesToCreate = [
      {
        workspaceId: workspace.id,
        boardId: board.id,
        userId: ownerUser.id,
        provider: 'openai',
        model: 'gpt-4o-mini',
        promptTokens: 1450,
        completionTokens: 620,
        estimatedCostUsd: 0.00059,
      },
      {
        workspaceId: workspace.id,
        boardId: board.id,
        userId: memberUsers.get('ba@nexora.demo')!.id,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        promptTokens: 2100,
        completionTokens: 980,
        estimatedCostUsd: 0.00042,
      },
    ];
    for (let i = existingUsageCount; i < entriesToCreate.length; i++) {
      await prisma.aiUsageLog.create({ data: entriesToCreate[i] });
    }
  }

  // Ensure SystemSetting default row exists
  await prisma.systemSetting.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default', isAiDisabled: false },
  });

  console.log('[seed-demo] Demo seed completed successfully.');
}

main()
  .catch((error) => {
    console.error('[seed-demo] Failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
