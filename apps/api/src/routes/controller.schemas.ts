import { z } from 'zod';

export const controllerAckSchema = z.object({
  junction_id: z.string().trim().min(1),
  command_id: z.string().trim().min(1),
  outcome: z.enum(['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK']),
  // Existing signal model uses phase (+ optional direction). Sample map shape is also accepted but phase is authoritative.
  reported_phase: z.enum(['GREEN', 'YELLOW', 'ALL_RED']).optional(),
  reported_direction: z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']).optional().nullable(),
  reported_state: z.record(z.string(), z.string()).optional(),
  delay_ms: z.number().int().min(0).max(60000).optional(),
  reason: z.string().trim().max(500).optional(),
});

export type ControllerAckRequest = z.infer<typeof controllerAckSchema>;
