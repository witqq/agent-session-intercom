import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { endpointIdSchema } from './endpoints.js';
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

export const endpointThreadAddressSchema = z.object({
  scheme: z.literal('codex-thread'),
  endpointId: endpointIdSchema,
  threadId: threadIdSchema,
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

export const agentIdentityV2Schema = agentIdentitySchema
  .extend({
    address: endpointThreadAddressSchema,
  })
  .refine((identity) => identity.threadId === identity.address.threadId, {
    message: 'Sender thread id must match the canonical sender address',
    path: ['address', 'threadId'],
  });

export const intercomEnvelopeV2Schema = z
  .object({
    protocol: z.literal('agent-session-intercom'),
    version: z.literal(2),
    messageId: z.uuid(),
    sentAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    correlationId: nonBlankStringSchema.optional(),
    sender: agentIdentityV2Schema,
    target: endpointThreadAddressSchema,
    replyTo: endpointThreadAddressSchema,
    content: z.object({
      type: z.literal('text'),
      text: nonBlankTextSchema,
    }),
  })
  .superRefine((envelope, context) => {
    if (
      envelope.replyTo.endpointId !== envelope.sender.address.endpointId ||
      envelope.replyTo.threadId !== envelope.sender.address.threadId
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Reply address must match the canonical sender address',
        path: ['replyTo'],
      });
    }
    if (Date.parse(envelope.expiresAt) <= Date.parse(envelope.sentAt)) {
      context.addIssue({
        code: 'custom',
        message: 'Envelope expiry must be after sentAt',
        path: ['expiresAt'],
      });
    }
  });

export type EndpointThreadAddress = z.infer<typeof endpointThreadAddressSchema>;
export type AgentIdentityV2 = z.infer<typeof agentIdentityV2Schema>;
export type IntercomEnvelopeV2 = z.infer<typeof intercomEnvelopeV2Schema>;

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

export interface CreateEnvelopeV2Input {
  readonly messageId: string;
  readonly sentAt: string;
  readonly expiresAt: string;
  readonly correlationId?: string;
  readonly text: string;
  readonly sender: AgentIdentityV2;
  readonly target: EndpointThreadAddress;
}

export function createEnvelopeV2(input: CreateEnvelopeV2Input): IntercomEnvelopeV2 {
  return intercomEnvelopeV2Schema.parse({
    protocol: 'agent-session-intercom',
    version: 2,
    messageId: input.messageId,
    sentAt: input.sentAt,
    expiresAt: input.expiresAt,
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    sender: input.sender,
    target: input.target,
    replyTo: input.sender.address,
    content: { type: 'text', text: input.text },
  });
}

export function serializeEnvelopeV2(envelope: IntercomEnvelopeV2): string {
  return `[agent-session-intercom/v2]\n${JSON.stringify(envelope)}`;
}
