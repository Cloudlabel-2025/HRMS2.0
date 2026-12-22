import { z } from 'zod';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const instant = z.string().datetime({ offset: true });
export const desktopOperationSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['attendance', 'leave', 'permission']),
  payload: z.record(z.string(), z.unknown()),
}).strict();
export const desktopDaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clockInAt: instant,
  clockOutAt: instant.nullable(),
  reason: z.string().max(500).default(''),
  baseUpdatedAt: z.string().nullable(),
  workProgress: z.array(z.object({
    type: z.literal('task'), taskDetails: z.string().max(2000),
    startTime: time, endTime: time.nullable(),
    status: z.enum(['pending', 'work_in_progress', 'completed', 'task_blocked', 'stopped']),
    remarks: z.string().max(2000).default(''),
    carriedForward: z.boolean().optional(), completedAt: time.optional(),
    completedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    tries: z.number().int().min(0).max(10000).optional(),
  }).strict()).max(200),
  breaks: z.array(z.object({
    type: z.string().min(1).max(50), name: z.string().max(100),
    ruleIdx: z.number().int().min(0).nullable(), start: time, end: time.nullable(),
  }).strict()).max(100),
  note: z.string().max(4000).default(''),
  permissionEnd: time.optional(),
  autoLoggedOut: z.literal(true).optional(),
}).strict();

// Include only business fields when detecting a concurrent attendance edit.
export function attendanceVersion(record) {
  return record?.updatedAt ? new Date(record.updatedAt).toISOString() : null;
}
