-- Серверная запись LiveKit Egress.
-- Существующие строки остаются клиентскими: source = CLIENT.
-- Одновременно в комнате может идти только одна незавершённая серверная запись.

CREATE TYPE "RecordingSource" AS ENUM ('CLIENT', 'LIVEKIT_EGRESS');

ALTER TABLE "room_recordings"
    ADD COLUMN "source" "RecordingSource" NOT NULL DEFAULT 'CLIENT',
    ADD COLUMN "egressId" TEXT,
    ADD COLUMN "livekitRoomName" TEXT,
    ADD COLUMN "startedAt" TIMESTAMP(3),
    ADD COLUMN "endedAt" TIMESTAMP(3),
    ADD COLUMN "errorMessage" VARCHAR(500);

CREATE UNIQUE INDEX "room_recordings_egressId_key" ON "room_recordings"("egressId");

CREATE INDEX "room_recordings_livekitRoomName_status_idx" ON "room_recordings"("livekitRoomName", "status");

CREATE UNIQUE INDEX "room_recordings_one_live_egress_idx" ON "room_recordings"("roomId") WHERE ("deletedAt" IS NULL AND "source" = 'LIVEKIT_EGRESS'::"RecordingSource" AND "status" IN ('STARTING'::"RecordingStatus", 'RECORDING'::"RecordingStatus", 'STOPPING'::"RecordingStatus", 'PROCESSING'::"RecordingStatus"));
