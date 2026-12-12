export const TRANSCRIPTION_QUEUE = 'recording-transcription';

export interface TranscriptionJobPayload {
  recordingId: string;
  /** Новый запуск удаляет старые сегменты до первой дорожки. */
  replace: boolean;
  /** Сегменты предыдущего прогона уже удалены, повтор их не трогает. */
  prepared: boolean;
  doneTrackIds: string[];
  /** Дорожки, которые уже признаны постоянной ошибкой и не должны считаться успехом. */
  failedTrackIds: string[];
}

export interface TranscriptionProgress {
  data: TranscriptionJobPayload;
  updateData(data: TranscriptionJobPayload): Promise<void>;
}

const ACTIVE_JOB_STATES = new Set([
  'active',
  'waiting',
  'delayed',
  'prioritized',
  'waiting-children',
  'paused',
]);

export function isActiveJobState(state: string): boolean {
  return ACTIVE_JOB_STATES.has(state);
}

/** attemptsMade в событии failed уже включает текущую попытку. */
export function isFinalAttempt(
  attemptsMade: number,
  maxAttempts: number,
): boolean {
  return attemptsMade >= maxAttempts;
}
