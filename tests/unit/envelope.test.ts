import { describe, expect, it } from 'vitest';
import {
  createEnvelope,
  createEnvelopeV2,
  intercomEnvelopeSchema,
  intercomEnvelopeV2Schema,
  serializeEnvelope,
  serializeEnvelopeV2,
} from '../../src/index.js';

describe('inter-agent envelope', () => {
  it('always carries sender metadata and an explicit reply address', () => {
    const envelope = createEnvelope({
      text: 'Please review the report.',
      messageId: '16e66e8a-008c-4f09-86d7-dcaef30c7d36',
      sentAt: '2026-08-14T17:30:00.000Z',
      sender: {
        kind: 'codex-agent',
        threadId: 'thread-sender',
        project: { name: 'source-project' },
        label: 'review-agent',
      },
    });

    expect(intercomEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(envelope.replyTo).toEqual({
      scheme: 'codex-thread',
      threadId: 'thread-sender',
      appServer: 'local-control',
    });
    expect(serializeEnvelope(envelope)).toContain('[agent-session-intercom/v1]');
  });

  it('rejects empty messages', () => {
    expect(() =>
      createEnvelope({
        text: '',
        sender: {
          kind: 'codex-agent',
          threadId: 'thread-sender',
          project: { name: 'source-project' },
        },
      }),
    ).toThrow();
  });

  it('rejects whitespace-only identity, project, label, and content values', () => {
    const baseInput = {
      text: 'message',
      sender: {
        kind: 'codex-agent' as const,
        threadId: 'thread-sender',
        project: { name: 'source-project' },
      },
    };

    expect(() => createEnvelope({ ...baseInput, text: '   ' })).toThrow('Text must not be blank');
    expect(() =>
      createEnvelope({ ...baseInput, sender: { ...baseInput.sender, threadId: '   ' } }),
    ).toThrow();
    expect(() =>
      createEnvelope({
        ...baseInput,
        sender: { ...baseInput.sender, project: { name: '   ' } },
      }),
    ).toThrow();
    expect(() =>
      createEnvelope({ ...baseInput, sender: { ...baseInput.sender, label: '   ' } }),
    ).toThrow();
  });

  it('rejects a reply address that does not match the sender thread', () => {
    const envelope = createEnvelope({
      text: 'Please review the report.',
      sender: {
        kind: 'codex-agent',
        threadId: 'thread-sender',
        project: { name: 'source-project' },
      },
    });

    expect(() =>
      intercomEnvelopeSchema.parse({
        ...envelope,
        replyTo: { ...envelope.replyTo, threadId: 'different-thread' },
      }),
    ).toThrow('Reply thread id must match sender thread id');
  });

  it('validates and serializes an endpoint-aware v2 envelope', () => {
    const envelope = v2Envelope();

    expect(intercomEnvelopeV2Schema.parse(envelope)).toEqual(envelope);
    expect(serializeEnvelopeV2(envelope)).toContain('[agent-session-intercom/v2]');
  });

  it('rejects every independent v2 sender/reply mismatch and non-later expiry', () => {
    const envelope = v2Envelope();
    const replyMismatches = [
      {
        ...envelope,
        replyTo: { ...envelope.replyTo, endpointId: 'ep_abcdefghijklmnopqrstuv' },
      },
      { ...envelope, replyTo: { ...envelope.replyTo, threadId: 'different-reply-thread' } },
      {
        ...envelope,
        sender: {
          ...envelope.sender,
          address: { ...envelope.sender.address, endpointId: 'ep_abcdefghijklmnopqrstuv' },
        },
      },
    ];

    for (const mismatch of replyMismatches) {
      expect(() => intercomEnvelopeV2Schema.parse(mismatch)).toThrow(
        'Reply address must match the canonical sender address',
      );
    }
    expect(() =>
      intercomEnvelopeV2Schema.parse({
        ...envelope,
        sender: { ...envelope.sender, threadId: 'different-sender-thread' },
      }),
    ).toThrow('Sender thread id must match the canonical sender address');
    for (const expiresAt of [envelope.sentAt, '2026-08-14T17:29:59.999Z']) {
      expect(() => intercomEnvelopeV2Schema.parse({ ...envelope, expiresAt })).toThrow(
        'Envelope expiry must be after sentAt',
      );
    }
  });
});

function v2Envelope() {
  return createEnvelopeV2({
    messageId: '16e66e8a-008c-4f09-86d7-dcaef30c7d36',
    sentAt: '2026-08-14T17:30:00.000Z',
    expiresAt: '2026-08-14T17:35:00.000Z',
    correlationId: 'correlation-1',
    text: 'Please review the report.',
    sender: {
      kind: 'codex-agent',
      threadId: 'thread-sender',
      address: {
        scheme: 'codex-thread',
        endpointId: 'ep_1234567890123456789012',
        threadId: 'thread-sender',
      },
      project: { name: 'source-project' },
      label: 'review-agent',
    },
    target: {
      scheme: 'codex-thread',
      endpointId: 'ep_abcdefghijklmnopqrstuv',
      threadId: 'thread-target',
    },
  });
}
