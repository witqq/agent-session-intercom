import { describe, expect, it } from 'vitest';
import {
  createEnvelopeV2,
  deliveryRecordSchema,
  deliveryRequestDigest,
  MAX_TTL_MS,
  normalizeDeliveryRequest,
  retryDelayMs,
  validateRetryPolicy,
} from '../../src/index.js';

const senderEndpointId = 'ep_1234567890123456789012';
const targetEndpointId = 'ep_abcdefghijklmnopqrstuv';

describe('reliable delivery policy', () => {
  it('normalizes every immutable request field into the idempotency digest', () => {
    const base = request();
    const digest = deliveryRequestDigest(normalizeDeliveryRequest(base));
    const changed = [
      { ...base, text: 'different' },
      { ...base, ttlMs: 2_000 },
      { ...base, correlationId: 'other' },
      { ...base, target: { ...base.target, endpointId: senderEndpointId } },
      { ...base, target: { ...base.target, threadId: 'different-target-thread' } },
      {
        ...base,
        sender: {
          ...base.sender,
          address: { ...base.sender.address, endpointId: targetEndpointId },
        },
      },
      {
        ...base,
        sender: {
          ...base.sender,
          threadId: 'different-sender-thread',
          address: { ...base.sender.address, threadId: 'different-sender-thread' },
        },
      },
      { ...base, sender: { ...base.sender, project: { name: 'different-project' } } },
      { ...base, sender: { ...base.sender, label: 'different-label' } },
    ];

    for (const input of changed) {
      expect(deliveryRequestDigest(normalizeDeliveryRequest(input))).not.toBe(digest);
    }
  });

  it('keeps generated envelope clocks outside the normalized digest', () => {
    const first = createEnvelopeV2({
      ...request(),
      messageId: '11111111-1111-4111-8111-111111111111',
      sentAt: '2026-08-15T00:00:00.000Z',
      expiresAt: '2026-08-15T00:00:01.000Z',
    });
    const later = createEnvelopeV2({
      ...request(),
      messageId: '22222222-2222-4222-8222-222222222222',
      sentAt: '2026-08-15T01:00:00.000Z',
      expiresAt: '2026-08-15T01:00:01.000Z',
    });
    const firstNormalized = normalizeDeliveryRequest({
      ...request(),
      sentAt: first.sentAt,
      expiresAt: first.expiresAt,
    });
    const laterNormalized = normalizeDeliveryRequest({
      ...request(),
      sentAt: later.sentAt,
      expiresAt: later.expiresAt,
    });

    expect(first.sentAt).not.toBe(later.sentAt);
    expect(firstNormalized).not.toHaveProperty('sentAt');
    expect(deliveryRequestDigest(firstNormalized)).toBe(deliveryRequestDigest(laterNormalized));
  });

  it('computes bounded deterministic exponential backoff from injected jitter', () => {
    const policy = validateRetryPolicy({
      retryCount: 3,
      initialDelayMs: 100,
      backoff: 2,
      jitter: 0.25,
    });

    expect([
      retryDelayMs(policy, 0, 0),
      retryDelayMs(policy, 1, 0.5),
      retryDelayMs(policy, 2, 1),
    ]).toEqual([75, 200, 500]);
  });

  it('rejects TTL and retry settings outside their public bounds', () => {
    expect(() => normalizeDeliveryRequest({ ...request(), ttlMs: 0 })).toThrow('TTL');
    expect(() => normalizeDeliveryRequest({ ...request(), ttlMs: 604_800_001 })).toThrow('TTL');
    const invalidPolicies = [
      { retryCount: -1, initialDelayMs: 0, backoff: 1, jitter: 0 },
      { retryCount: 6, initialDelayMs: 0, backoff: 1, jitter: 0 },
      { retryCount: 1, initialDelayMs: -1, backoff: 1, jitter: 0 },
      { retryCount: 1, initialDelayMs: 10_001, backoff: 1, jitter: 0 },
      { retryCount: 1, initialDelayMs: 1.5, backoff: 1, jitter: 0 },
      { retryCount: 1, initialDelayMs: 0, backoff: 0.9, jitter: 0 },
      { retryCount: 1, initialDelayMs: 0, backoff: 4.1, jitter: 0 },
      { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: -0.1 },
      { retryCount: 1, initialDelayMs: 0, backoff: 1, jitter: 1.1 },
    ];
    for (const policy of invalidPolicies) {
      expect(() => validateRetryPolicy(policy)).toThrow();
    }
  });

  it('caps a jittered exponential delay at the public maximum', () => {
    const policy = validateRetryPolicy({
      retryCount: 2,
      initialDelayMs: 10_000,
      backoff: 4,
      jitter: 1,
    });

    expect(retryDelayMs(policy, 1, 1)).toBe(10_000);
  });

  it('rejects delivery ledger states without their status-specific evidence', () => {
    const common = {
      messageId: '11111111-1111-4111-8111-111111111111',
      requestDigest: 'a'.repeat(64),
      senderEndpointId,
      senderThreadId: 'thread-sender',
      targetEndpointId,
      targetThreadId: 'thread-target',
      sentAt: '2026-08-15T00:00:00.000Z',
      expiresAt: '2026-08-15T00:00:01.000Z',
      ttlMs: 1_000,
      attempt: 1,
      updatedAt: '2026-08-15T00:00:00.000Z',
    };

    expect(deliveryRecordSchema.safeParse({ ...common, status: 'prepared' }).success).toBe(false);
    expect(deliveryRecordSchema.safeParse({ ...common, status: 'delivered' }).success).toBe(false);
    expect(
      deliveryRecordSchema.safeParse({ ...common, status: 'unknown', reason: 'refused' }).success,
    ).toBe(false);
    expect(
      deliveryRecordSchema.safeParse({
        ...common,
        senderThreadId: undefined,
        status: 'unknown',
        reason: 'ambiguous',
      }).success,
    ).toBe(false);
    expect(
      deliveryRecordSchema.safeParse({
        ...common,
        targetThreadId: undefined,
        status: 'rejected',
        reason: 'expired',
      }).success,
    ).toBe(false);

    const validStates = [
      {
        ...common,
        status: 'prepared',
        leaseOwner: '22222222-2222-4222-8222-222222222222',
        leaseExpiresAt: '2026-08-15T00:00:00.500Z',
      },
      { ...common, status: 'delivered', acceptedBy: 'turn/start', turnId: 'turn-1' },
      { ...common, status: 'rejected', reason: 'expired' },
      { ...common, status: 'unknown', reason: 'ambiguous' },
    ];
    for (const state of validStates) {
      expect(deliveryRecordSchema.safeParse(state).success).toBe(true);
      expect(deliveryRecordSchema.safeParse({ ...state, senderThreadId: undefined }).success).toBe(
        false,
      );
      expect(deliveryRecordSchema.safeParse({ ...state, targetThreadId: undefined }).success).toBe(
        false,
      );
    }
  });

  it('requires durable expiry to equal sentAt plus the stored TTL', () => {
    const valid = {
      messageId: '11111111-1111-4111-8111-111111111111',
      requestDigest: 'a'.repeat(64),
      senderEndpointId,
      senderThreadId: 'thread-sender',
      targetEndpointId,
      targetThreadId: 'thread-target',
      sentAt: '2026-08-15T00:00:00.000Z',
      expiresAt: '2026-08-15T00:00:01.000Z',
      ttlMs: 1_000,
      attempt: 1,
      updatedAt: '2026-08-15T00:00:00.000Z',
      status: 'unknown',
      reason: 'ambiguous',
    };

    expect(deliveryRecordSchema.safeParse(valid).success).toBe(true);
    for (const expiresAt of [
      '2026-08-14T23:59:59.999Z',
      valid.sentAt,
      '2026-08-15T00:00:00.999Z',
      '2026-08-15T00:00:01.001Z',
    ]) {
      expect(deliveryRecordSchema.safeParse({ ...valid, expiresAt }).success).toBe(false);
    }
  });

  it('applies the public TTL ceiling to durable delivery records', () => {
    const common = {
      messageId: '11111111-1111-4111-8111-111111111111',
      requestDigest: 'a'.repeat(64),
      senderEndpointId,
      senderThreadId: 'thread-sender',
      targetEndpointId,
      targetThreadId: 'thread-target',
      sentAt: '2026-08-15T00:00:00.000Z',
      ttlMs: MAX_TTL_MS,
      attempt: 1,
      updatedAt: '2026-08-15T00:00:00.000Z',
      status: 'unknown',
      reason: 'ambiguous',
    };

    expect(
      deliveryRecordSchema.safeParse({
        ...common,
        expiresAt: new Date(Date.parse(common.sentAt) + MAX_TTL_MS).toISOString(),
      }).success,
    ).toBe(true);
    expect(
      deliveryRecordSchema.safeParse({
        ...common,
        ttlMs: MAX_TTL_MS + 1,
        expiresAt: new Date(Date.parse(common.sentAt) + MAX_TTL_MS + 1).toISOString(),
      }).success,
    ).toBe(false);
  });
});

function request() {
  return {
    sender: {
      kind: 'codex-agent' as const,
      threadId: 'thread-sender',
      address: {
        scheme: 'codex-thread' as const,
        endpointId: senderEndpointId,
        threadId: 'thread-sender',
      },
      project: { name: 'source-project' },
    },
    target: {
      scheme: 'codex-thread' as const,
      endpointId: targetEndpointId,
      threadId: 'thread-target',
    },
    text: 'test-only message',
    ttlMs: 1_000,
    correlationId: 'correlation-1',
  };
}
