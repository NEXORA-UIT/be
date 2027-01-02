-- CreateEnum
CREATE TYPE "AsyncJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');

-- AlterTable
ALTER TABLE "WikiPage"
  ADD COLUMN "isPotentiallyStale" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "staleReason" TEXT;

-- CreateTable
CREATE TABLE "AsyncJobRun" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "boardId" UUID,
    "type" TEXT NOT NULL,
    "status" "AsyncJobStatus" NOT NULL DEFAULT 'QUEUED',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "targetId" UUID,
    "resultJson" JSONB,
    "error" TEXT,
    "createdBy" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AsyncJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AsyncJobRun_workspaceId_status_createdAt_idx" ON "AsyncJobRun"("workspaceId", "status", "createdAt");
CREATE INDEX "AsyncJobRun_boardId_status_idx" ON "AsyncJobRun"("boardId", "status");
CREATE INDEX "AsyncJobRun_type_targetId_idx" ON "AsyncJobRun"("type", "targetId");

-- AddForeignKey
ALTER TABLE "AsyncJobRun" ADD CONSTRAINT "AsyncJobRun_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AsyncJobRun" ADD CONSTRAINT "AsyncJobRun_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AsyncJobRun" ADD CONSTRAINT "AsyncJobRun_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
