import { z } from 'zod';

export const serviceStatusSchema = z.enum(['ok', 'degraded', 'error']);

export const dependencyCheckStatusSchema = z.enum(['ok', 'unconfigured', 'error']);

export const dependencyHealthSchema = z.object({
  status: dependencyCheckStatusSchema,
  latencyMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
});

export const healthCheckResponseSchema = z.object({
  status: serviceStatusSchema,
  service: z.string().min(1),
  timestamp: z.string().min(1),
  uptimeSeconds: z.number().nonnegative(),
});

export const readinessCheckResponseSchema = healthCheckResponseSchema.extend({
  dependencies: z.object({
    database: dependencyHealthSchema,
    redis: dependencyHealthSchema,
  }),
});
