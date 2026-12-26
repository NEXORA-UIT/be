-- Wave 1, Wave 2, AI Follow-ups, and SOC Bypass/Audit Schema Migration
-- Written idempotently so `prisma migrate deploy` succeeds cleanly on both
-- fresh databases and existing dev databases that previously used `db push`.

-- Board playbook fields (Wave 2)
ALTER TABLE "Board"
  ADD COLUMN IF NOT EXISTS "playbookTemplate" TEXT,
  ADD COLUMN IF NOT EXISTS "playbookMarkdown" TEXT;

-- BoardMembership functional role (Wave 2)
ALTER TABLE "BoardMembership"
  ADD COLUMN IF NOT EXISTS "functionalRole" TEXT;

-- AiMessage follow-up metadata
ALTER TABLE "AiMessage"
  ADD COLUMN IF NOT EXISTS "referencedCards" JSONB,
  ADD COLUMN IF NOT EXISTS "status" TEXT,
  ADD COLUMN IF NOT EXISTS "executionSteps" JSONB;

-- AiProposal follow-up metadata & message link
ALTER TABLE "AiProposal"
  ADD COLUMN IF NOT EXISTS "messageId" UUID,
  ADD COLUMN IF NOT EXISTS "reason" TEXT,
  ADD COLUMN IF NOT EXISTS "assignmentWarning" TEXT;

CREATE INDEX IF NOT EXISTS "AiProposal_messageId_idx" ON "AiProposal"("messageId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'AiProposal_messageId_fkey'
  ) THEN
    ALTER TABLE "AiProposal"
      ADD CONSTRAINT "AiProposal_messageId_fkey"
      FOREIGN KEY ("messageId") REFERENCES "AiMessage"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- SecurityIncident (Wave 1 + SOC false-positive bypass)
CREATE TABLE IF NOT EXISTS "SecurityIncident" (
  "id" UUID NOT NULL,
  "userId" UUID,
  "workspaceId" UUID,
  "boardId" UUID,
  "incidentType" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "actionTaken" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "promptHash" VARCHAR(64),
  "bypassApprovedAt" TIMESTAMPTZ(3),
  "bypassExpiresAt" TIMESTAMPTZ(3),
  "bypassApprovedBy" UUID,
  "isSynthetic" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SecurityIncident_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "SecurityIncident"
  ADD COLUMN IF NOT EXISTS "promptHash" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "bypassApprovedAt" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "bypassExpiresAt" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "bypassApprovedBy" UUID,
  ADD COLUMN IF NOT EXISTS "isSynthetic" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "SecurityIncident_createdAt_idx" ON "SecurityIncident"("createdAt");
CREATE INDEX IF NOT EXISTS "SecurityIncident_incidentType_createdAt_idx" ON "SecurityIncident"("incidentType", "createdAt");
CREATE INDEX IF NOT EXISTS "SecurityIncident_userId_idx" ON "SecurityIncident"("userId");
CREATE INDEX IF NOT EXISTS "SecurityIncident_userId_promptHash_bypassExpiresAt_idx" ON "SecurityIncident"("userId", "promptHash", "bypassExpiresAt");

-- SystemAuditLog (SOC audit trail & BYOK vault audit)
CREATE TABLE IF NOT EXISTS "SystemAuditLog" (
  "id" UUID NOT NULL,
  "actorUserId" UUID NOT NULL,
  "action" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "metadata" JSONB,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SystemAuditLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SystemAuditLog_targetType_targetId_createdAt_idx" ON "SystemAuditLog"("targetType", "targetId", "createdAt");
CREATE INDEX IF NOT EXISTS "SystemAuditLog_actorUserId_createdAt_idx" ON "SystemAuditLog"("actorUserId", "createdAt");

-- WorkspaceLlmConfig (Wave 1 BYOK Vault)
CREATE TABLE IF NOT EXISTS "WorkspaceLlmConfig" (
  "id" UUID NOT NULL,
  "workspaceId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "fallbackProvider" TEXT,
  "modelName" TEXT,
  "fallbackModelName" TEXT,
  "encryptedApiKey" TEXT NOT NULL,
  "keyLast4" TEXT NOT NULL,
  "keyVersion" INTEGER NOT NULL DEFAULT 1,
  "isEnabled" BOOLEAN NOT NULL DEFAULT true,
  "lastTestedAt" TIMESTAMPTZ(3),
  "lastTestStatus" TEXT,
  "updatedBy" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "WorkspaceLlmConfig_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "WorkspaceLlmConfig_workspaceId_key" ON "WorkspaceLlmConfig"("workspaceId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'WorkspaceLlmConfig_workspaceId_fkey'
  ) THEN
    ALTER TABLE "WorkspaceLlmConfig"
      ADD CONSTRAINT "WorkspaceLlmConfig_workspaceId_fkey"
      FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AiUsageLog (Wave 1 AI token & cost tracking)
CREATE TABLE IF NOT EXISTS "AiUsageLog" (
  "id" UUID NOT NULL,
  "workspaceId" UUID,
  "boardId" UUID,
  "userId" UUID,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "promptTokens" INTEGER NOT NULL DEFAULT 0,
  "completionTokens" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "AiUsageLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AiUsageLog_createdAt_idx" ON "AiUsageLog"("createdAt");
CREATE INDEX IF NOT EXISTS "AiUsageLog_workspaceId_createdAt_idx" ON "AiUsageLog"("workspaceId", "createdAt");
