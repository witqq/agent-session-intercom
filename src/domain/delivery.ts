import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  agentIdentityV2Schema,
  endpointThreadAddressSchema,
  type AgentIdentityV2,
  type EndpointThreadAddress,
} from './envelope.js';
import { endpointIdSchema } from './endpoints.js';
import { nonBlankTextSchema, threadIdSchema, validatePositiveSafeInteger } from './primitives.js';

export const deliveryStatusSchema = z.enum(['delivered', 'rejected', 'unknown']);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const MAX_RETRY_COUNT = 5;
export const MAX_RETRY_DELAY_MS = 10_000;
export const MAX_RETRY_BACKOFF = 4;

export interface NormalizedDeliveryRequest {
  readonly protocolVersion: 2;
  readonly sender: AgentIdentityV2;
  readonly target: EndpointThreadAddress;
  readonly content: { readonly type: 'text'; readonly text: string };
  readonly ttlMs: number;
  readonly correlationId?: string;
}

export interface DeliveryRequestInput {
  readonly sender: AgentIdentityV2;
  readonly target: EndpointThreadAddress;
  readonly text: string;
  readonly ttlMs: number;
  readonly correlationId?: string;
}

export interface RetryPolicy {
  readonly retryCount: number;
  readonly initialDelayMs: number;
  readonly backoff: number;
  readonly jitter: number;
}

const deliveryRecordBaseSchema = z.object({
  messageId: z.uuid(),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  senderEndpointId: endpointIdSchema,
  senderThreadId: threadIdSchema,
  targetEndpointId: endpointIdSchema,
  targetThreadId: threadIdSchema,
  sentAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  ttlMs: z.number().int().positive().max(MAX_TTL_MS),
  attempt: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});

export const deliveryRecordSchema = z
  .discriminatedUnion('status', [
    deliveryRecordBaseSchema.extend({
      status: z.literal('prepared'),
      leaseOwner: z.uuid(),
      leaseExpiresAt: z.iso.datetime(),
    }),
    deliveryRecordBaseSchema.extend({
      status: z.literal('delivered'),
      acceptedBy: z.enum(['turn/start', 'turn/steer']),
      turnId: z.string().trim().min(1),
    }),
    deliveryRecordBaseSchema.extend({
      status: z.literal('rejected'),
      reason: z.enum(['expired', 'refused', 'pre-dispatch']),
    }),
    deliveryRecordBaseSchema.extend({
      status: z.literal('unknown'),
      reason: z.enum(['ambiguous', 'contended']),
    }),
  ])
  .superRefine((record, context) => {
    if (Date.parse(record.expiresAt) - Date.parse(record.sentAt) !== record.ttlMs) {
      context.addIssue({
        code: 'custom',
        message: 'Delivery expiry must equal sentAt plus TTL',
        path: ['expiresAt'],
      });
    }
  });

export type DeliveryRecord = z.infer<typeof deliveryRecordSchema>;

export interface ReserveDeliveryInput {
  readonly messageId: string;
  readonly requestDigest: string;
  readonly senderEndpointId: string;
  readonly senderThreadId: string;
  readonly targetEndpointId: string;
  readonly targetThreadId: string;
  readonly ttlMs: number;
  readonly now: number;
  readonly leaseMs: number;
  readonly retryUnknown: boolean;
}

export type DeliveryReservation =
  | { readonly kind: 'owner'; readonly record: DeliveryRecord; readonly leaseOwner: string }
  | { readonly kind: 'contender'; readonly record: DeliveryRecord }
  | { readonly kind: 'settled'; readonly record: DeliveryRecord };

export type DeliverySettlement =
  | {
      readonly status: 'delivered';
      readonly acceptedBy: 'turn/start' | 'turn/steer';
      readonly targetThreadId: string;
      readonly turnId: string;
    }
  | { readonly status: 'rejected'; readonly reason: 'expired' | 'refused' | 'pre-dispatch' }
  | { readonly status: 'unknown'; readonly reason: 'ambiguous' | 'contended' };

export interface DeliveryLedger {
  reserveDelivery(input: ReserveDeliveryInput): Promise<DeliveryReservation>;
  getDelivery(messageId: string): Promise<DeliveryRecord | undefined>;
  settleDelivery(
    messageId: string,
    leaseOwner: string,
    settlement: DeliverySettlement,
    now: number,
  ): Promise<DeliveryRecord>;
}

export type DeliveryFailureClassification = 'retryable' | 'rejected' | 'unknown';
export type DeliveryErrorClassifier = (error: unknown) => DeliveryFailureClassification;

export function assertMatchingDeliveryRequestDigest(expected: string, actual: string): void {
  if (expected !== actual) {
    throw new Error('Message id is already reserved for a different delivery request');
  }
}

export function normalizeDeliveryRequest(input: DeliveryRequestInput): NormalizedDeliveryRequest {
  const ttlMs = validatePositiveSafeInteger(input.ttlMs, 'TTL');
  if (ttlMs > MAX_TTL_MS) {
    throw new Error(`TTL must not exceed ${MAX_TTL_MS}ms`);
  }
  const correlationId =
    input.correlationId === undefined
      ? undefined
      : z.string().trim().min(1).parse(input.correlationId);
  return {
    protocolVersion: 2,
    sender: agentIdentityV2Schema.parse(input.sender),
    target: endpointThreadAddressSchema.parse(input.target),
    content: { type: 'text', text: nonBlankTextSchema.parse(input.text) },
    ttlMs,
    ...(correlationId === undefined ? {} : { correlationId }),
  };
}

export function deliveryRequestDigest(request: NormalizedDeliveryRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

// Legacy receipts retain their original spelling for reply correlation.
export function messageIdKey(messageId: string): string {
  return messageId.toLowerCase();
}

export const messageIdKeySchema = z.uuid().transform(messageIdKey);

export function validateMessageId(value: string | undefined): string {
  return messageIdKeySchema.parse(value ?? randomUUID());
}

export function validateRetryPolicy(policy: RetryPolicy): RetryPolicy {
  if (!Number.isSafeInteger(policy.retryCount) || policy.retryCount < 0 || policy.retryCount > 5) {
    throw new Error(`Retry count must be an integer between 0 and ${MAX_RETRY_COUNT}`);
  }
  if (
    !Number.isSafeInteger(policy.initialDelayMs) ||
    policy.initialDelayMs < 0 ||
    policy.initialDelayMs > MAX_RETRY_DELAY_MS
  ) {
    throw new Error(`Retry delay must be an integer between 0 and ${MAX_RETRY_DELAY_MS}`);
  }
  if (
    !Number.isFinite(policy.backoff) ||
    policy.backoff < 1 ||
    policy.backoff > MAX_RETRY_BACKOFF
  ) {
    throw new Error(`Retry backoff must be between 1 and ${MAX_RETRY_BACKOFF}`);
  }
  if (!Number.isFinite(policy.jitter) || policy.jitter < 0 || policy.jitter > 1) {
    throw new Error('Retry jitter must be between 0 and 1');
  }
  return policy;
}

export function retryDelayMs(
  policy: RetryPolicy,
  retryIndex: number,
  jitterSample: number,
): number {
  validateRetryPolicy(policy);
  if (!Number.isSafeInteger(retryIndex) || retryIndex < 0 || retryIndex >= policy.retryCount) {
    throw new Error('Retry index is outside the configured retry policy');
  }
  if (!Number.isFinite(jitterSample) || jitterSample < 0 || jitterSample > 1) {
    throw new Error('Jitter sample must be between 0 and 1');
  }
  const base = Math.min(MAX_RETRY_DELAY_MS, policy.initialDelayMs * policy.backoff ** retryIndex);
  const factor = 1 - policy.jitter + 2 * policy.jitter * jitterSample;
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(base * factor));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
