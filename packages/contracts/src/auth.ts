import { z } from 'zod';
import type { AuthSessionInfo, UserSummary } from '@atlas/shared-types';

const emailSchema = z.string().trim().email().max(254);

/**
 * Request payload schema for user registration.
 * Passwords are never trimmed so intentional leading/trailing characters are preserved.
 */
export const registerRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(80),
});

/**
 * Request payload schema for password-based login.
 */
export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(1),
});

/**
 * Public user profile summary schema.
 */
export const userSummarySchema: z.ZodType<UserSummary> = z.object({
  id: z.string().min(1),
  email: emailSchema,
  displayName: z.string().min(1),
  createdAt: z.string().min(1),
});

/**
 * Response payload schema for GET /auth/me (and session-returning auth endpoints).
 */
export const authMeResponseSchema: z.ZodType<AuthSessionInfo> = z.object({
  sessionId: z.string().min(1),
  user: userSummarySchema,
  expiresAt: z.string().min(1),
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type AuthMeResponse = z.infer<typeof authMeResponseSchema>;
