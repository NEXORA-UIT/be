-- CreateEnum
CREATE TYPE "WikiVisibility" AS ENUM ('WORKSPACE', 'BOARD', 'RESTRICTED');

-- CreateEnum
CREATE TYPE "WikiIndexStatus" AS ENUM ('IDLE', 'QUEUED', 'INDEXING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "WikiLinkType" AS ENUM ('WIKI_PAGE', 'CARD', 'GITHUB_PR');

-- CreateTable
CREATE TABLE "WikiPage" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "boardId" UUID,
    "parentId" UUID,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "contentMarkdown" TEXT NOT NULL DEFAULT '',
    "visibility" "WikiVisibility" NOT NULL DEFAULT 'WORKSPACE',
    "allowedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allowedFunctionalRoles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isPinned" BOOLEAN NOT NULL DEFAULT false,
    "indexStatus" "WikiIndexStatus" NOT NULL DEFAULT 'IDLE',
    "lastIndexedAt" TIMESTAMPTZ(3),
    "indexError" TEXT,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdBy" UUID NOT NULL,
    "updatedBy" UUID NOT NULL,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WikiPage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WikiPageVersion" (
    "id" UUID NOT NULL,
    "pageId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "contentMarkdown" TEXT NOT NULL,
    "editedBy" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WikiPageVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WikiLink" (
    "id" UUID NOT NULL,
    "sourcePageId" UUID NOT NULL,
    "targetPageId" UUID,
    "targetCardId" UUID,
    "targetPrUrl" VARCHAR(2048),
    "linkType" "WikiLinkType" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WikiLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WikiPage_workspaceId_deletedAt_idx" ON "WikiPage"("workspaceId", "deletedAt");
CREATE INDEX "WikiPage_workspaceId_boardId_deletedAt_idx" ON "WikiPage"("workspaceId", "boardId", "deletedAt");
CREATE INDEX "WikiPage_parentId_idx" ON "WikiPage"("parentId");

-- Partial unique indexes so soft-deleted pages in Trash do not block recreating a slug
CREATE UNIQUE INDEX "WikiPage_workspaceId_slug_workspace_active_key"
    ON "WikiPage"("workspaceId", "slug")
    WHERE "boardId" IS NULL AND "deletedAt" IS NULL;

CREATE UNIQUE INDEX "WikiPage_workspaceId_boardId_slug_board_active_key"
    ON "WikiPage"("workspaceId", "boardId", "slug")
    WHERE "boardId" IS NOT NULL AND "deletedAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "WikiPageVersion_pageId_version_key" ON "WikiPageVersion"("pageId", "version");
CREATE INDEX "WikiPageVersion_pageId_createdAt_idx" ON "WikiPageVersion"("pageId", "createdAt");

-- CreateIndex
CREATE INDEX "WikiLink_sourcePageId_idx" ON "WikiLink"("sourcePageId");
CREATE INDEX "WikiLink_targetPageId_idx" ON "WikiLink"("targetPageId");
CREATE INDEX "WikiLink_targetCardId_idx" ON "WikiLink"("targetCardId");

-- AddForeignKey
ALTER TABLE "WikiPage" ADD CONSTRAINT "WikiPage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WikiPage" ADD CONSTRAINT "WikiPage_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "Board"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WikiPage" ADD CONSTRAINT "WikiPage_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "WikiPage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "WikiPage" ADD CONSTRAINT "WikiPage_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WikiPage" ADD CONSTRAINT "WikiPage_updatedBy_fkey" FOREIGN KEY ("updatedBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WikiPageVersion" ADD CONSTRAINT "WikiPageVersion_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "WikiPage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WikiPageVersion" ADD CONSTRAINT "WikiPageVersion_editedBy_fkey" FOREIGN KEY ("editedBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WikiLink" ADD CONSTRAINT "WikiLink_sourcePageId_fkey" FOREIGN KEY ("sourcePageId") REFERENCES "WikiPage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WikiLink" ADD CONSTRAINT "WikiLink_targetPageId_fkey" FOREIGN KEY ("targetPageId") REFERENCES "WikiPage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WikiLink" ADD CONSTRAINT "WikiLink_targetCardId_fkey" FOREIGN KEY ("targetCardId") REFERENCES "Card"("id") ON DELETE SET NULL ON UPDATE CASCADE;
