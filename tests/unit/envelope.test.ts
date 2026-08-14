import { describe, expect, it } from 'vitest';
import { createEnvelope, intercomEnvelopeSchema, serializeEnvelope } from '../../src/index.js';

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
});
