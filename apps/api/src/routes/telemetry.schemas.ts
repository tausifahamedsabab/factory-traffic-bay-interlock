import { z } from 'zod';

export const telemetryEventSchema = z.object({
  event_id: z.string().trim().min(1),
  junction_id: z.string().trim().min(1),
  vehicle_id: z.string().trim().min(1),
  vehicle_type: z.enum(['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE']),
  direction: z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']),
  sequence_no: z.number().int().positive(),
  event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
  timestamp: z.string().datetime({ offset: true }),
});

export type TelemetryEventRequest = z.infer<typeof telemetryEventSchema>;
