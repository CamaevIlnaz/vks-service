-- Шкала MP4 рядом с исходными метками GigaAM. Повторный расчёт обновляет те же строки.

ALTER TABLE "recording_transcript_segments" ADD COLUMN "videoStartTime" INTEGER;
ALTER TABLE "recording_transcript_segments" ADD COLUMN "videoEndTime" INTEGER;

ALTER TABLE "recording_transcript_segments" ADD CONSTRAINT "recording_transcript_segments_video_time_check" CHECK (
    ("videoStartTime" IS NULL AND "videoEndTime" IS NULL)
    OR (
        "videoStartTime" IS NOT NULL
        AND "videoEndTime" IS NOT NULL
        AND "videoEndTime" >= "videoStartTime"
    )
);

CREATE INDEX "recording_transcript_segments_recordingId_videoStartTime_idx" ON "recording_transcript_segments"("recordingId", "videoStartTime");
