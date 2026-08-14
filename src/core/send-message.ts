import type { AppServerClient } from '../app-server/client.js';
import { turnStartResultSchema, turnSteerResultSchema } from '../app-server/schemas.js';
import { readThread } from '../app-server/threads.js';
import {
  createEnvelope,
  serializeEnvelope,
  type AgentIdentity,
  type IntercomEnvelope,
} from '../domain/envelope.js';
import { validateThreadId } from '../domain/primitives.js';

export interface SendMessageInput {
  readonly targetThreadId: string;
  readonly text: string;
  readonly sender: AgentIdentity;
}

export interface SendMessageResult {
  readonly acceptedBy: 'turn/start' | 'turn/steer';
  readonly targetThreadId: string;
  readonly turnId: string;
  readonly envelope: IntercomEnvelope;
}

export async function sendMessage(
  client: AppServerClient,
  input: SendMessageInput,
): Promise<SendMessageResult> {
  const targetThreadId = validateThreadId(input.targetThreadId, 'Target thread id');
  const envelope = createEnvelope({ text: input.text, sender: input.sender });
  const thread = await readThread(client, targetThreadId);
  const appServerInput = [{ type: 'text', text: serializeEnvelope(envelope) }];

  if (thread.status.type === 'active') {
    const activeTurn = [...(thread.turns ?? [])]
      .reverse()
      .find((turn) => turn.status === 'inProgress');
    if (activeTurn === undefined) {
      throw new Error('Target thread is active but has no in-progress turn id');
    }
    const result = turnSteerResultSchema.parse(
      await client.request('turn/steer', {
        threadId: targetThreadId,
        expectedTurnId: activeTurn.id,
        input: appServerInput,
      }),
    );
    return {
      acceptedBy: 'turn/steer',
      targetThreadId,
      turnId: result.turnId,
      envelope,
    };
  }

  if (thread.status.type === 'systemError') {
    throw new Error('Target thread is in systemError state');
  }

  if (thread.status.type === 'notLoaded') {
    await client.request('thread/resume', { threadId: targetThreadId });
  }

  const result = turnStartResultSchema.parse(
    await client.request('turn/start', {
      threadId: targetThreadId,
      input: appServerInput,
    }),
  );
  return {
    acceptedBy: 'turn/start',
    targetThreadId,
    turnId: result.turn.id,
    envelope,
  };
}
