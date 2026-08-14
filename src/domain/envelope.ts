import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nonBlankStringSchema, nonBlankTextSchema, threadIdSchema } from './primitives.js';

export const agentIdentitySchema = z.object({
  kind: z.literal('codex-agent'),
  threadId: threadIdSchema,
  project: z.object({
    name: nonBlankStringSchema,
  }),
  label: nonBlankStringSchema.optional(),
});

export const replyAddressSchema = z.object({
  scheme: z.literal('codex-thread'),
  threadId: threadIdSchema,
  appServer: z.literal('local-control'),
});

export const intercomEnvelopeSchema = z
  .object({
    protocol: z.literal('agent-session-intercom'),
    version: z.literal(1),
    messageId: z.uuid(),
    sentAt: z.iso.datetime(),
    sender: agentIdentitySchema,
    replyTo: replyAddressSchema,
    content: z.object({
      type: z.literal('text'),
      text: nonBlankTextSchema,
    }),
  })
  .refine((envelope) => envelope.replyTo.threadId === envelope.sender.threadId, {
    message: 'Reply thread id must match sender thread id',
    path: ['replyTo', 'threadId'],
  });

export type AgentIdentity = z.infer<typeof agentIdentitySchema>;
export type IntercomEnvelope = z.infer<typeof intercomEnvelopeSchema>;

export interface CreateEnvelopeInput {
  readonly text: string;
  readonly sender: AgentIdentity;
  readonly messageId?: string;
  readonly sentAt?: string;
}

export function createEnvelope(input: CreateEnvelopeInput): IntercomEnvelope {
  return intercomEnvelopeSchema.parse({
    protocol: 'agent-session-intercom',
    version: 1,
    messageId: input.messageId ?? randomUUID(),
    sentAt: input.sentAt ?? new Date().toISOString(),
    sender: input.sender,
    replyTo: {
      scheme: 'codex-thread',
      threadId: input.sender.threadId,
      appServer: 'local-control',
    },
    content: {
      type: 'text',
      text: input.text,
    },
  });
}

export function serializeEnvelope(envelope: IntercomEnvelope): string {
  return `[agent-session-intercom/v1]\n${JSON.stringify(envelope)}`;
}
