import { describe, expect, it } from 'vitest';
import {
  contactSchema,
  findPeers,
  normalizeContactAlias,
  prepareReplyDelivery,
  type DeliveryRecord,
  type PeerSummary,
} from '../../src/index.js';

const senderEndpointId = 'ep_1234567890123456789012';
const targetEndpointId = 'ep_abcdefghijklmnopqrstuv';

describe('stable contact addressing', () => {
  it('normalizes aliases once and rejects non-normalized persisted aliases', () => {
    expect(normalizeContactAlias('  Report-Agent  ')).toBe('report-agent');
    expect(() =>
      contactSchema.parse({
        alias: 'Report-Agent',
        endpointId: senderEndpointId,
        threadId: 'thread-sender',
      }),
    ).toThrow('Contact alias must be normalized');
  });

  it('gives an exact alias precedence over broader metadata matches', () => {
    const peers = [
      peer({ alias: 'report', project: 'other' }),
      peer({ endpointId: targetEndpointId, threadId: 'thread-other', project: 'report' }),
    ];

    expect(findPeers('REPORT', peers)).toEqual({ kind: 'one', matches: [peers[0]] });
  });

  it('reports safe metadata ambiguity instead of selecting one candidate', () => {
    const peers = [
      peer({ alias: 'first', project: 'reports' }),
      peer({ alias: 'second', endpointId: targetEndpointId, project: 'reports' }),
    ];

    expect(findPeers('report', peers)).toEqual({ kind: 'many', matches: peers });
  });
});

describe('reply authorization', () => {
  it('routes to the original sender and correlates the new message', () => {
    const original = delivery();
    const sender = {
      kind: 'codex-agent' as const,
      threadId: original.targetThreadId,
      address: {
        scheme: 'codex-thread' as const,
        endpointId: original.targetEndpointId,
        threadId: original.targetThreadId,
      },
      project: { name: 'target-project' },
    };

    expect(prepareReplyDelivery(original, sender)).toEqual({
      sender,
      target: {
        scheme: 'codex-thread',
        endpointId: original.senderEndpointId,
        threadId: original.senderThreadId,
      },
      correlationId: original.messageId,
    });
  });

  it('rejects the same thread id observed on another endpoint', () => {
    const original = delivery();

    expect(() =>
      prepareReplyDelivery(original, {
        kind: 'codex-agent',
        threadId: original.targetThreadId,
        address: {
          scheme: 'codex-thread',
          endpointId: original.senderEndpointId,
          threadId: original.targetThreadId,
        },
        project: { name: 'other-project' },
      }),
    ).toThrow('Reply sender is not the original delivery target');
  });
});

function peer(overrides: Partial<PeerSummary> = {}): PeerSummary {
  const endpointId = overrides.endpointId ?? senderEndpointId;
  const threadId = overrides.threadId ?? 'thread-sender';
  return {
    address: `${endpointId}:${threadId}`,
    endpointId,
    threadId,
    live: true,
    ...overrides,
  };
}

function delivery(): DeliveryRecord {
  return {
    messageId: '11111111-1111-4111-8111-111111111111',
    requestDigest: 'a'.repeat(64),
    senderEndpointId,
    senderThreadId: 'thread-sender',
    targetEndpointId,
    targetThreadId: 'thread-target',
    sentAt: '2026-08-15T00:00:00.000Z',
    expiresAt: '2026-08-15T00:05:00.000Z',
    ttlMs: 300_000,
    attempt: 1,
    updatedAt: '2026-08-15T00:00:01.000Z',
    status: 'delivered',
    acceptedBy: 'turn/start',
    turnId: 'turn-new',
  };
}
