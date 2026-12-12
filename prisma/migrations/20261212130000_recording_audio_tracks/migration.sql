-- Отдельные аудиодорожки микрофонов. Общий MP4 остаётся в room_recordings.

CREATE TYPE "RecordingAudioStatus" AS ENUM ('STARTING', 'RECORDING', 'STOPPING', 'READY', 'FAILED');

CREATE TABLE "recording_audio_tracks" (
    "id" UUID NOT NULL,
    "recordingId" UUID NOT NULL,
    "participantId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "trackId" TEXT NOT NULL,
    "egressId" TEXT,
    "storageKey" TEXT NOT NULL,
    "status" "RecordingAudioStatus" NOT NULL DEFAULT 'STARTING',
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "fileSize" BIGINT,
    "duration" DOUBLE PRECISION,
    "errorMessage" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recording_audio_tracks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "recording_audio_tracks_recordingId_trackId_key" ON "recording_audio_tracks"("recordingId", "trackId");

CREATE UNIQUE INDEX "recording_audio_tracks_egressId_key" ON "recording_audio_tracks"("egressId");

CREATE INDEX "recording_audio_tracks_recordingId_status_idx" ON "recording_audio_tracks"("recordingId", "status");

CREATE INDEX "recording_audio_tracks_sessionId_idx" ON "recording_audio_tracks"("sessionId");

CREATE INDEX "recording_audio_tracks_participantId_idx" ON "recording_audio_tracks"("participantId");

ALTER TABLE "recording_audio_tracks" ADD CONSTRAINT "recording_audio_tracks_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "room_recordings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "recording_audio_tracks" ADD CONSTRAINT "recording_audio_tracks_participantId_fkey" FOREIGN KEY ("participantId") REFERENCES "ConferenceParticipant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "recording_audio_tracks" ADD CONSTRAINT "recording_audio_tracks_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ConferenceParticipantSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
