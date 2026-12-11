import type { RecordingStatus } from '../../generated/prisma/client.js';

export const RECORDING_SOCKET_EVENTS = {
  started: 'recording:started',
  stopped: 'recording:stopped',
  ready: 'recording:ready',
  failed: 'recording:failed',
} as const;

export type RecordingSocketEvent =
  (typeof RECORDING_SOCKET_EVENTS)[keyof typeof RECORDING_SOCKET_EVENTS];

/** Состояние серверной записи для участников конференции. Секретов и путей к файлу нет. */
export interface RecordingSignal {
  recordingId: string;
  conferenceId: string;
  roomId: string;
  status: RecordingStatus;
  startedAt: string | null;
}
