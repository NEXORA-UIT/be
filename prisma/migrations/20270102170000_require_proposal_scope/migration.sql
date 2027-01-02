ALTER TABLE "AiProposal"
  ADD CONSTRAINT "AiProposal_scope_check"
  CHECK ("workspaceId" IS NOT NULL OR "boardId" IS NOT NULL);
