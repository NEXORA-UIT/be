-- BE-W1.2 (#27): Persist structured GitHub references on AI assistant messages
ALTER TABLE "AiMessage"
  ADD COLUMN IF NOT EXISTS "githubReferences" JSONB;
