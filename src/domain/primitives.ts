import { z } from 'zod';

export const nonBlankStringSchema = z.string().trim().min(1);
export const threadIdSchema = nonBlankStringSchema;
export const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'Text must not be blank',
});

const positiveSafeIntegerSchema = z
  .number()
  .refine((value) => Number.isSafeInteger(value) && value > 0);

export function validateNonBlankString(value: string, label: string): string {
  const result = nonBlankStringSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`${label} must not be blank`);
  }
  return result.data;
}

export function validateThreadId(value: string, label = 'Thread id'): string {
  return validateNonBlankString(value, label);
}

export function validatePositiveSafeInteger(value: number, label: string): number {
  if (!positiveSafeIntegerSchema.safeParse(value).success) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}
