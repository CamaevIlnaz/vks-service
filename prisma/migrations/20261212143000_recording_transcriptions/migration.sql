-- Транскрипция аудиодорожек. Одна строка на запись, сегменты заменяются при повторе.

CREATE TYPE "RecordingTranscriptionStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "recording_transcriptions" (
    "id" UUID NOT NULL,
    "recordingId" UUID NOT NULL,
    "status" "RecordingTranscriptionStatus" NOT NULL DEFAULT 'PENDING',
    "errorMessage" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "recording_transcriptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "recording_transcriptions_recordingId_key" ON "recording_transcriptions"("recordingId");

CREATE INDEX "recording_transcriptions_status_createdAt_idx" ON "recording_transcriptions"("status", "createdAt");

ALTER TABLE "recording_transcriptions" ADD CONSTRAINT "recording_transcriptions_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "room_recordings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "recording_transcript_segments" (
    "id" UUID NOT NULL,
    "recordingId" UUID NOT NULL,
    "audioTrackId" UUID NOT NULL,
    "participantId" UUID NOT NULL,
    "startTime" INTEGER NOT NULL,
    "endTime" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "words" JSONB,

    CONSTRAINT "recording_transcript_segments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recording_transcript_segments_time_check" CHECK ("startTime" >= 0 AND "endTime" >= "startTime")
);

CREATE INDEX "recording_transcript_segments_recordingId_startTime_idx" ON "recording_transcript_segments"("recordingId", "startTime");

CREATE INDEX "recording_transcript_segments_audioTrackId_idx" ON "recording_transcript_segments"("audioTrackId");

CREATE INDEX "recording_transcript_segments_participantId_idx" ON "recording_transcript_segments"("participantId");

ALTER TABLE "recording_transcript_segments" ADD CONSTRAINT "recording_transcript_segments_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "room_recordings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "recording_transcript_segments" ADD CONSTRAINT "recording_transcript_segments_audioTrackId_fkey" FOREIGN KEY ("audioTrackId") REFERENCES "recording_audio_tracks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "recording_transcript_segments" ADD CONSTRAINT "recording_transcript_segments_participantId_fkey" FOREIGN KEY ("participantId") REFERENCES "ConferenceParticipant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
