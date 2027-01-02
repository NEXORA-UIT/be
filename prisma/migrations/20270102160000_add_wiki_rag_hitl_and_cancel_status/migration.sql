-- AlterEnum
ALTER TYPE "AiActionType" ADD VALUE IF NOT EXISTS 'UPDATE_WIKI_PAGE';

-- AlterEnum
ALTER TYPE "AsyncJobStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

-- AlterTable: Allow workspace-level AiProposals (boardId nullable + workspaceId)
ALTER TABLE "AiProposal"
  ALTER COLUMN "boardId" DROP NOT NULL,
  ADD COLUMN "workspaceId" UUID;

-- Backfill workspaceId from Board for existing proposals
UPDATE "AiProposal" AS p
SET "workspaceId" = b."workspaceId"
FROM "Board" AS b
WHERE p."boardId" = b."id" AND p."workspaceId" IS NULL;

-- CreateIndex
CREATE INDEX "AiProposal_workspaceId_status_createdAt_idx" ON "AiProposal"("workspaceId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "AiProposal"
  ADD CONSTRAINT "AiProposal_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
