-- Ensure pgvector extension is enabled
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "SystemRole" AS ENUM ('USER', 'SYSTEM_ADMIN');

-- CreateEnum
CREATE TYPE "DocumentStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "GitActivityType" AS ENUM ('COMMIT', 'PULL_REQUEST');

-- CreateEnum
CREATE TYPE "AiMessageRole" AS ENUM ('USER', 'ASSISTANT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "AiProposalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "AiActionType" AS ENUM (
  'CREATE_CARD',
  'CREATE_CARDS_BATCH',
  'BREAKDOWN_CARD_TASKS',
  'RESCHEDULE_CARD',
  'REASSIGN_CARD',
  'MOVE_CARD',
  'LINK_DEPENDENCIES'
);

-- AlterTable
ALTER TABLE "User"
  ADD COLUMN "systemRole" "SystemRole" NOT NULL DEFAULT 'USER',
  ADD COLUMN "headline" TEXT,
  ADD COLUMN "skills" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "bio" TEXT;

-- AlterTable
ALTER TABLE "OAuthAccount"
  ADD COLUMN "providerUsername" TEXT,
  ADD COLUMN "accessTokenEncrypted" TEXT,
  ADD COLUMN "scopes" TEXT;

-- AlterTable
ALTER TABLE "BoardMembership"
  ADD COLUMN "specialty" TEXT,
  ADD COLUMN "skills" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "maxActiveCards" INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN "githubUsername" TEXT;

-- CreateTable
CREATE TABLE "documents" (
  "id" UUID NOT NULL,
  "board_id" UUID NOT NULL,
  "uploaded_by" UUID NOT NULL,
  "file_name" VARCHAR(255) NOT NULL,
  "storage_key" VARCHAR(512) NOT NULL,
  "mime_type" VARCHAR(128) NOT NULL,
  "file_size" BIGINT NOT NULL CHECK ("file_size" >= 0),
  "checksum" VARCHAR(64) NOT NULL,
  "status" "DocumentStatus" NOT NULL DEFAULT 'PENDING',
  "processing_token" UUID,
  "processing_generation" UUID,
  "chunk_count" INTEGER NOT NULL DEFAULT 0 CHECK ("chunk_count" >= 0),
  "deleted_at" TIMESTAMPTZ(3),
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_chunks" (
  "id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "chunk_index" INTEGER NOT NULL CHECK ("chunk_index" >= 0),
  "content" TEXT NOT NULL,
  "page_number" INTEGER CHECK ("page_number" IS NULL OR "page_number" > 0),
  "start_offset" INTEGER,
  "end_offset" INTEGER,
  "embedding" vector(1024) NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "document_chunks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chk_document_chunks_offsets" CHECK (
    ("start_offset" IS NULL AND "end_offset" IS NULL)
    OR (
      "start_offset" IS NOT NULL
      AND "end_offset" IS NOT NULL
      AND "start_offset" >= 0
      AND "end_offset" > "start_offset"
    )
  )
);

-- CreateTable
CREATE TABLE "GitHubConnection" (
  "id" UUID NOT NULL,
  "boardId" UUID NOT NULL,
  "connectedBy" UUID NOT NULL,
  "repoOwner" TEXT NOT NULL,
  "repoName" TEXT NOT NULL,
  "repoFullName" TEXT NOT NULL,
  "webhookId" BIGINT,
  "webhookSecret" TEXT,
  "webhookStatus" TEXT NOT NULL DEFAULT 'PENDING',
  "lastSyncedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "GitHubConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CardGitActivity" (
  "id" UUID NOT NULL,
  "connectionId" UUID NOT NULL,
  "cardId" UUID NOT NULL,
  "activityType" "GitActivityType" NOT NULL,
  "externalId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "authorName" TEXT,
  "authorAvatarUrl" TEXT,
  "branchName" TEXT,
  "prState" TEXT,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CardGitActivity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiConversation" (
  "id" UUID NOT NULL,
  "boardId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "title" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "AiConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiMessage" (
  "id" UUID NOT NULL,
  "conversationId" UUID NOT NULL,
  "role" "AiMessageRole" NOT NULL,
  "content" TEXT NOT NULL,
  "citations" JSONB,
  "toolCalls" JSONB,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "AiMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiProposal" (
  "id" UUID NOT NULL,
  "boardId" UUID NOT NULL,
  "conversationId" UUID,
  "requestedBy" UUID NOT NULL,
  "decidedBy" UUID,
  "actionType" "AiActionType" NOT NULL,
  "status" "AiProposalStatus" NOT NULL DEFAULT 'PENDING',
  "summary" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL,
  "editedPayload" JSONB,
  "targetSnapshotsJson" JSONB,
  "idempotencyKey" TEXT,
  "decisionResultJson" JSONB,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "decidedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "AiProposal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemSetting" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "isAiDisabled" BOOLEAN NOT NULL DEFAULT false,
  "maintenanceMessage" TEXT,
  "updatedBy" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_documents_board_id" ON "documents"("board_id");

-- CreateIndex
CREATE INDEX "idx_documents_status" ON "documents"("status");

-- CreateIndex
CREATE INDEX "idx_documents_board_deleted_at" ON "documents"("board_id", "deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "uk_document_chunks_doc_chunk_idx" ON "document_chunks"("document_id", "chunk_index");

-- CreateIndex
CREATE INDEX "idx_document_chunks_embedding_hnsw" ON "document_chunks" USING hnsw ("embedding" vector_cosine_ops);

-- CreateIndex
CREATE INDEX "GitHubConnection_boardId_idx" ON "GitHubConnection"("boardId");

-- CreateIndex
CREATE UNIQUE INDEX "GitHubConnection_boardId_repoFullName_key" ON "GitHubConnection"("boardId", "repoFullName");

-- CreateIndex
CREATE INDEX "CardGitActivity_cardId_occurredAt_idx" ON "CardGitActivity"("cardId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "CardGitActivity_connectionId_activityType_externalId_key" ON "CardGitActivity"("connectionId", "activityType", "externalId");

-- CreateIndex
CREATE INDEX "AiConversation_boardId_userId_updatedAt_idx" ON "AiConversation"("boardId", "userId", "updatedAt");

-- CreateIndex
CREATE INDEX "AiMessage_conversationId_createdAt_idx" ON "AiMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AiProposal_idempotencyKey_key" ON "AiProposal"("idempotencyKey");

-- CreateIndex
CREATE INDEX "AiProposal_boardId_status_createdAt_idx" ON "AiProposal"("boardId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AiProposal_conversationId_idx" ON "AiProposal"("conversationId");

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubConnection" ADD CONSTRAINT "GitHubConnection_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubConnection" ADD CONSTRAINT "GitHubConnection_connectedBy_fkey" FOREIGN KEY ("connectedBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CardGitActivity" ADD CONSTRAINT "CardGitActivity_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "GitHubConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CardGitActivity" ADD CONSTRAINT "CardGitActivity_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "Card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiConversation" ADD CONSTRAINT "AiConversation_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiConversation" ADD CONSTRAINT "AiConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiMessage" ADD CONSTRAINT "AiMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AiConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiProposal" ADD CONSTRAINT "AiProposal_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiProposal" ADD CONSTRAINT "AiProposal_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AiConversation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiProposal" ADD CONSTRAINT "AiProposal_requestedBy_fkey" FOREIGN KEY ("requestedBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiProposal" ADD CONSTRAINT "AiProposal_decidedBy_fkey" FOREIGN KEY ("decidedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
