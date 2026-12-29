-- Wave B (#19): Membership, RAG lexical/metadata, and cron cleanup indexes (idempotent)
-- Note: document_chunks(document_id, chunk_index) and idx_document_chunks_embedding_hnsw
-- already exist from 20261212103000_ws0_foundation, so they are intentionally NOT duplicated here.

CREATE INDEX IF NOT EXISTS "BoardMembership_boardId_role_idx"
  ON "BoardMembership"("boardId", "role");

CREATE INDEX IF NOT EXISTS "AiProposal_status_expiresAt_idx"
  ON "AiProposal"("status", "expiresAt");

CREATE INDEX IF NOT EXISTS "RefreshToken_expiresAt_idx"
  ON "RefreshToken"("expiresAt");

CREATE INDEX IF NOT EXISTS "RefreshToken_revokedAt_idx"
  ON "RefreshToken"("revokedAt");

CREATE INDEX IF NOT EXISTS "SystemAuditLog_createdAt_idx"
  ON "SystemAuditLog"("createdAt");

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'document_chunks'
  ) THEN
    CREATE INDEX IF NOT EXISTS "document_chunks_content_tsv_idx"
      ON "document_chunks" USING gin (to_tsvector('simple', coalesce("content", '')));
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'documents'
  ) THEN
    CREATE INDEX IF NOT EXISTS "documents_metadata_gin_idx"
      ON "documents" USING gin ("metadata");
  END IF;
END $$;
