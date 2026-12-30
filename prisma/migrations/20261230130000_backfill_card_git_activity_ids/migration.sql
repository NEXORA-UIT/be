-- Keep the canonical activity when a retry has already written it.
DELETE FROM "CardGitActivity" AS legacy
USING "CardGitActivity" AS canonical
WHERE legacy."cardId" IS NOT NULL
  AND strpos(legacy."externalId", '#') = 0
  AND canonical."connectionId" = legacy."connectionId"
  AND canonical."activityType" = legacy."activityType"
  AND canonical."externalId" = legacy."externalId" || '#' || legacy."cardId"::text;

UPDATE "CardGitActivity"
SET "externalId" = "externalId" || '#' || "cardId"::text
WHERE "cardId" IS NOT NULL AND strpos("externalId", '#') = 0;
