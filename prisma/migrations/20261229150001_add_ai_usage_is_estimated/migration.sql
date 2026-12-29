-- Wave A (#18): Add transparent estimation flag on AiUsageLog (idempotent)
ALTER TABLE "AiUsageLog"
  ADD COLUMN IF NOT EXISTS "isEstimated" BOOLEAN NOT NULL DEFAULT false;
