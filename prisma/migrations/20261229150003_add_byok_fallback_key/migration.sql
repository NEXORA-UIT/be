-- Wave C (#21): Add BYOK fallback API key columns on WorkspaceLlmConfig (idempotent)
ALTER TABLE "WorkspaceLlmConfig"
  ADD COLUMN IF NOT EXISTS "encryptedFallbackApiKey" TEXT,
  ADD COLUMN IF NOT EXISTS "fallbackKeyLast4" TEXT;
