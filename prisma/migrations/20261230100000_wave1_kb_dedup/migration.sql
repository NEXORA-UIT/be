-- BE-W1.1 (#26): Partial unique index for SHA-256 deduplication per board on non-deleted documents
CREATE UNIQUE INDEX IF NOT EXISTS "uk_documents_board_checksum_active"
  ON "documents" ("board_id", "checksum")
  WHERE "deleted_at" IS NULL;
