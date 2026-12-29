-- Wave B (#19): BoardMembership (boardId, role) & RAG document_chunks/documents indexes (idempotent)
CREATE INDEX IF NOT EXISTS "BoardMembership_boardId_role_idx"
  ON "BoardMembership"("boardId", "role");

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'document_chunks'
  ) THEN
    CREATE INDEX IF NOT EXISTS "document_chunks_document_id_idx"
      ON "document_chunks"("document_id");

    CREATE INDEX IF NOT EXISTS "document_chunks_content_tsv_idx"
      ON "document_chunks" USING gin (to_tsvector('simple', coalesce("content", '')));

    BEGIN
      CREATE INDEX IF NOT EXISTS "document_chunks_embedding_hnsw_idx"
        ON "document_chunks" USING hnsw ("embedding" vector_cosine_ops)
        WITH (m = 16, ef_construction = 64);
    EXCEPTION WHEN OTHERS THEN
      -- Skip HNSW creation if pgvector version or column type does not support it in this environment
      RAISE NOTICE 'Skipping HNSW index creation: %', SQLERRM;
    END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'documents'
  ) THEN
    CREATE INDEX IF NOT EXISTS "documents_metadata_gin_idx"
      ON "documents" USING gin ("metadata");
  END IF;
END $$;
