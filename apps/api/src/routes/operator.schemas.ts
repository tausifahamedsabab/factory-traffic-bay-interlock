import { z } from 'zod';

export const manualGreenRequestSchema = z.object({
  command: z.literal('MANUAL_GREEN_REQUEST'),
  direction: z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']),
  operator_id: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  duration_seconds: z.number().int().positive(),
  request_id: z.string().trim().min(1),
});

export const returnToAutomaticSchema = z.object({
  command: z.literal('RETURN_TO_AUTOMATIC'),
  operator_id: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  request_id: z.string().trim().min(1),
});

export const operatorCommandSchema = z.discriminatedUnion('command', [
  manualGreenRequestSchema,
  returnToAutomaticSchema,
]);

export const createJunctionSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  configuration: z.object({
    manual_override_enabled: z.boolean().optional().default(true),
    max_manual_duration_seconds: z.number().int().positive().max(3600).optional().default(300),
  }).optional().default({ manual_override_enabled: true, max_manual_duration_seconds: 300 }),
});

export const historyQuerySchema = z.object({
  event_type: z.string().trim().min(1).optional(),
  direction: z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']).optional(),
  mode: z.enum(['MANUAL', 'AUTO']).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});
