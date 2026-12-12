export interface VideoInterval {
  videoStartTime: number;
  videoEndTime: number;
}

export interface TimelineWord {
  text: string;
  startTime: number;
  endTime: number;
  videoStartTime?: number;
  videoEndTime?: number;
}

/**
 * Смещение аудиофайла относительно t=0 общего MP4.
 * Обе метки — фактическое начало медиа в файле Egress.
 * Если одной из них нет, смещение не выдумывается.
 */
export function timelineOffsetMs(
  videoStartedAt: Date | null,
  audioStartedAt: Date | null,
): number | null {
  if (!videoStartedAt || !audioStartedAt) {
    return null;
  }

  const offset = audioStartedAt.getTime() - videoStartedAt.getTime();

  if (!Number.isSafeInteger(offset)) {
    return null;
  }

  return offset;
}

/** Переносит интервал с начала аудиофайла на шкалу MP4. Отрицательное начало не зажимается. */
export function shiftToVideo(
  offsetMs: number,
  startTime: number,
  endTime: number,
): VideoInterval | null {
  const videoStartTime = offsetMs + startTime;
  const videoEndTime = offsetMs + endTime;

  if (
    !Number.isSafeInteger(videoStartTime) ||
    !Number.isSafeInteger(videoEndTime) ||
    videoEndTime < videoStartTime
  ) {
    return null;
  }

  return { videoStartTime, videoEndTime };
}

/**
 * Сохраняет startTime и endTime GigaAM и добавляет метки MP4.
 * Без смещения видеометки не ставятся.
 */
export function alignWords(
  words: Array<{ text: string; startTime: number; endTime: number }> | null,
  offsetMs: number | null,
): TimelineWord[] | null {
  if (!words) {
    return null;
  }

  return words.map((word) => {
    const base = {
      text: word.text,
      startTime: word.startTime,
      endTime: word.endTime,
    };

    if (offsetMs === null) {
      return base;
    }

    const shifted = shiftToVideo(offsetMs, word.startTime, word.endTime);

    if (!shifted) {
      return base;
    }

    return {
      ...base,
      videoStartTime: shifted.videoStartTime,
      videoEndTime: shifted.videoEndTime,
    };
  });
}

/** Длительность MP4 в миллисекундах. Секунды файла не заменяются оценкой по часам. */
export function videoDurationMs(durationSeconds: number | null): number | null {
  if (
    durationSeconds === null ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds < 0
  ) {
    return null;
  }

  const millis = Math.round(durationSeconds * 1000);

  return Number.isSafeInteger(millis) ? millis : null;
}
