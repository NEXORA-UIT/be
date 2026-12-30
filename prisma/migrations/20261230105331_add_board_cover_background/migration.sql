-- AlterTable
ALTER TABLE "Board" ADD COLUMN     "coverStorageKey" TEXT,
ADD COLUMN     "backgroundUrl" TEXT,
ADD COLUMN     "backgroundStorageKey" TEXT,
ADD COLUMN     "backgroundPreset" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Board_coverStorageKey_key" ON "Board"("coverStorageKey");

-- CreateIndex
CREATE UNIQUE INDEX "Board_backgroundStorageKey_key" ON "Board"("backgroundStorageKey");
