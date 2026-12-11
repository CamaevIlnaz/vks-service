-- Записи комнат. Файл хранится вне PostgreSQL.
-- Запись не связана со встречей и конференцией.
-- Доступ из recording_shares не даёт права войти в комнату.

-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('UPLOADING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "room_recordings" (
    "id" UUID NOT NULL,
    "roomId" UUID NOT NULL,
    "createdById" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "status" "RecordingStatus" NOT NULL DEFAULT 'UPLOADING',
    "storageKey" TEXT,
    "mimeType" TEXT NOT NULL,
    "fileSize" INTEGER,
    "duration" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "room_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recording_shares" (
    "id" UUID NOT NULL,
    "recordingId" UUID NOT NULL,
    "userId" INTEGER NOT NULL,
    "sharedById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "recording_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "room_recordings_roomId_deletedAt_createdAt_idx" ON "room_recordings"("roomId", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "room_recordings_createdById_deletedAt_createdAt_idx" ON "room_recordings"("createdById", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "room_recordings_status_createdAt_idx" ON "room_recordings"("status", "createdAt");

-- CreateIndex
CREATE INDEX "recording_shares_userId_expiresAt_idx" ON "recording_shares"("userId", "expiresAt");

-- CreateIndex
CREATE INDEX "recording_shares_sharedById_idx" ON "recording_shares"("sharedById");

-- CreateIndex
CREATE UNIQUE INDEX "recording_shares_recordingId_userId_key" ON "recording_shares"("recordingId", "userId");

-- AddForeignKey
ALTER TABLE "room_recordings" ADD CONSTRAINT "room_recordings_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_recordings" ADD CONSTRAINT "room_recordings_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_shares" ADD CONSTRAINT "recording_shares_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "room_recordings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_shares" ADD CONSTRAINT "recording_shares_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_shares" ADD CONSTRAINT "recording_shares_sharedById_fkey" FOREIGN KEY ("sharedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
