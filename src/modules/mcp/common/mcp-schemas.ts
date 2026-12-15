import * as z from 'zod';
import { isMeetingInstant } from '../../meetings/meeting-time.js';

export const uuidSchema = z.uuid('Ожидается UUID');

export const pageSchema = z
  .number()
  .int()
  .min(1)
  .max(10_000)
  .default(1)
  .describe('Номер страницы, начиная с 1');

export const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(50)
  .default(20)
  .describe('Размер страницы, не больше 50');

export const confirmationIdSchema = z
  .uuid()
  .optional()
  .describe(
    'Идентификатор подтверждения со страницы confirmUrl. Не подставляйте его сами и не используйте confirm: true',
  );

export const meetingInstantSchema = z
  .string()
  .refine(isMeetingInstant, 'Дата должна быть в ISO 8601 с часовым поясом')
  .describe('ISO 8601 с часовым поясом, например 2027-03-01T10:00:00Z');

export const userIdSchema = z
  .number()
  .int()
  .min(1)
  .describe('Числовой id зарегистрированного пользователя');
