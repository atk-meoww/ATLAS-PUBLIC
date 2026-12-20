import { BadRequestException } from '@nestjs/common';
import type { z } from 'zod';

/**
 * Validates untrusted input against a Zod schema and throws a sanitized 400 BadRequestException on failure.
 */
export function parseWithZod<TOutput, TDef extends z.ZodTypeDef = z.ZodTypeDef, TInput = TOutput>(
  schema: z.ZodType<TOutput, TDef, TInput>,
  input: unknown,
): TOutput {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  const firstIssue = result.error.issues[0];
  const path = firstIssue?.path.length ? `${firstIssue.path.join('.')}: ` : '';
  const detail = firstIssue?.message ?? 'Invalid request payload';
  throw new BadRequestException(`${path}${detail}`);
}
