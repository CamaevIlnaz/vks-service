-- Новые статусы серверной записи. Значения нельзя использовать в этой же транзакции.

ALTER TYPE "RecordingStatus" ADD VALUE 'STARTING';
ALTER TYPE "RecordingStatus" ADD VALUE 'RECORDING';
ALTER TYPE "RecordingStatus" ADD VALUE 'STOPPING';
ALTER TYPE "RecordingStatus" ADD VALUE 'PROCESSING';
