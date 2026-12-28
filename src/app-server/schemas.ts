import { z } from 'zod';
import { nonBlankTextSchema } from '../domain/primitives.js';

export const threadStatusSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('notLoaded') }).passthrough(),
  z.object({ type: z.literal('idle') }).passthrough(),
  z.object({ type: z.literal('systemError') }).passthrough(),
  z
    .object({ type: z.literal('active'), activeFlags: z.array(z.string()).optional() })
    .passthrough(),
]);

export const turnSchema = z
  .object({
    id: z.string().min(1),
    status: z.string(),
  })
  .passthrough();

export const threadSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().nullable().optional(),
    parentThreadId: nonBlankTextSchema.nullable().optional(),
    preview: z.string().optional(),
    cwd: z.string().nullable().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional(),
    status: threadStatusSchema,
    turns: z.array(turnSchema).optional(),
  })
  .passthrough();

export const threadListResultSchema = z.object({
  data: z.array(threadSchema),
  nextCursor: z.string().nullable(),
});

export const threadReadResultSchema = z.object({ thread: threadSchema });
export const loadedThreadsSchema = z.object({
  data: z.array(nonBlankTextSchema),
  nextCursor: z.string().nullable(),
});
export const latestTurnResultSchema = z.object({
  data: z.tuple([turnSchema.extend({ id: nonBlankTextSchema })]),
});
export const turnStartResultSchema = z.object({
  turn: z.object({ id: nonBlankTextSchema }).passthrough(),
});
export const turnSteerResultSchema = z.object({ turnId: nonBlankTextSchema });

export type CodexThread = z.infer<typeof threadSchema>;
